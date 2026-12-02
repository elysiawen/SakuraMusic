import type { FastifyInstance } from 'fastify';
import { badRequest, upstreamError } from '../lib/errors';
import { isPlatform, type Platform } from '../upstream/types';
import { platformManifest } from '../platforms/registry';
import * as catalog from '../services/catalog';
import { loadStoredCookie, resolveCookie } from '../services/credentials';
import { loadRadioBatch } from '../services/radio';
import { createStreamUrl, probeStream, type ResolvedStream } from '../services/stream';
import { requireUser } from '../services/users';
import { findActiveGrant } from '../services/vipShares';

function assertPlatform(value: string): Platform {
  if (!isPlatform(value)) throw badRequest('不支持的平台标识');
  return value;
}

/**
 * 允许的档位参数。少一个就会在 `/api/play/resolve` 被 400 挡掉 ——
 * 音质面板里刚点完就报「不支持的音质参数」。
 */
const QUALITIES = new Set(['standard', 'high', 'lossless', 'hires', 'spatial', 'master', 'surround']);

const SEARCH_TYPES = new Set(['song', 'artist', 'album', 'playlist']);

export async function registerMusicRoutes(app: FastifyInstance): Promise<void> {
  /** 平台清单：静态能力供设置页渲染开关，客户端不用把平台名写死。 */
  app.get('/api/platforms', async () => ({ items: platformManifest() }));

  /**
   * 聚合搜索。
   * `type=song`（默认）会把各平台曲目混排去重，同一首歌带多个 sources；
   * 其余类型（歌手/专辑/歌单）按平台并列返回，不做跨平台合并。
   * `platforms` 是用户启用集合（逗号分隔），缺省表示全平台。
   */
  app.get<{
    Querystring: {
      keyword?: string;
      type?: string;
      page?: string;
      limit?: string;
      platforms?: string;
    };
  }>('/api/search', async (request) => {
    const user = await requireUser(request);
    const keyword = String(request.query.keyword ?? '').trim();
    if (!keyword) throw badRequest('请输入搜索关键词');
    const type = String(request.query.type ?? 'song');
    if (!SEARCH_TYPES.has(type)) throw badRequest('不支持的搜索类型');
    const page = Math.max(1, Number(request.query.page ?? 1) || 1);
    const limit = Math.min(50, Math.max(1, Number(request.query.limit ?? 20) || 20));
    return catalog.aggregateSearch(
      request,
      user.id,
      keyword,
      type as catalog.SearchType,
      page,
      limit,
      request.query.platforms,
    );
  });

  /** 歌手详情：基本信息 + 热门歌曲 + 专辑列表。 */
  app.get<{ Params: { platform: string; id: string } }>('/api/artist/:platform/:id', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    return catalog.loadArtist(request, user.id, platform, request.params.id);
  });

  /** 专辑详情：专辑信息 + 完整曲目。 */
  app.get<{ Params: { platform: string; id: string } }>('/api/album/:platform/:id', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    return catalog.loadAlbum(request, user.id, platform, request.params.id);
  });

  /** 单曲详情。 */
  app.get<{ Params: { platform: string; id: string } }>('/api/track/:platform/:id', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    const track = await catalog.loadTrack(request, user.id, platform, request.params.id);
    if (!track) throw badRequest('未找到该歌曲');
    return { track };
  });

  /** 歌词（按行 LRC + 翻译/罗马音 + 上游有则返回逐字歌词，由客户端选择）。 */
  app.get<{ Params: { platform: string; id: string } }>('/api/track/:platform/:id/lyric', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    return catalog.loadLyric(request, user.id, platform, request.params.id);
  });

  /**
   * 解析播放地址。
   * 返回的是网关自己的流地址（带短时效令牌），浏览器可直接交给 `<audio src>`。
   */
  app.post<{
    Body: {
      platform?: string;
      id?: string;
      quality?: string;
      vip?: boolean;
      /** VIP 歌曲用谁的会员：auto（自动，默认）/ shared（优先借来的）/ own（仅自己）。 */
      shareMode?: string;
    };
  }>('/api/play/resolve', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(String(request.body?.platform ?? ''));
    const id = String(request.body?.id ?? '');
    if (!id) throw badRequest('缺少歌曲 ID');
    const quality = String(request.body?.quality ?? 'high');
    if (!QUALITIES.has(quality)) throw badRequest('不支持的音质参数');
    /*
     * 这首歌是不是 VIP 专享。由客户端带上（`UnifiedTrack.vip`），缺省表示客户端不知道
     * （老数据 / 历史记录里没存这个字段）—— 那时才由网关补查一次歌曲详情。
     *
     * 它只影响「要不要借别人的会员」，**不影响电台、发现页、平台歌单**：
     * 那些接口始终用登录用户自己的凭据（见 catalog / radio），与会员共享无关。
     */
    const vipHint = typeof request.body?.vip === 'boolean' ? request.body.vip : undefined;
    /*
     * 用户对「VIP 歌曲用谁的会员」的选择，按平台在客户端保存：
     *   auto   自动：自己播得了就用自己的，自己播不了/只能试听才借（缺省，等于改动前的行为）；
     *   shared 优先共享：VIP 歌曲优先用借来的，借不到才退回自己的；
     *   own    仅自己：从不借用。
     * 普通歌曲不受它影响 —— 永远用自己的凭据。
     */
    const shareModeRaw = String(request.body?.shareMode ?? 'auto');
    const shareMode: 'auto' | 'shared' | 'own' =
      shareModeRaw === 'shared' || shareModeRaw === 'own' ? shareModeRaw : 'auto';

    const cookie = await resolveCookie(request, platform, user.id);

    /*
     * 先解析一次：拿不到地址时立刻报错（而不是让播放器静默失败），同时预热流地址缓存。
     * 解析失败不在这里直接抛 —— 还要看有没有别人分享的会员可以借。
     */
    let resolved: ResolvedStream | null = null;
    let ownError: unknown = null;
    try {
      resolved = await probeStream(platform, id, quality, cookie);
    } catch (error) {
      ownError = error;
    }

    /*
     * 会员共享：**只有 VIP 歌曲**才可能借别人的会员，普通歌曲一律用自己的凭据 ——
     * 那才符合「电台/推荐/我的歌单还是我自己的账号」：那些功能本来就不走这里，
     * 播放鉴权也不该无差别地换成别人的账号。供方的 cookie 全程留在网关里。
     *
     * `shareMode` 决定 VIP 歌曲的取舍：auto 自己不行才借 / shared 优先借 / own 从不借。
     */
    let streamCookie = cookie;
    let sharedBy: { userId: string; name: string } | undefined;
    const ownCannotPlay = !resolved || resolved.trial;
    // 只有这两种情况才可能借：用户选了「优先共享」，或自己确实播不了。
    // 自己能正常播放的普通歌曲连授权都不去查（省掉一次数据库往返）。
    const mayBorrow = shareMode === 'shared' || ownCannotPlay;
    if (shareMode !== 'own' && mayBorrow) {
      // 共享是锦上添花：数据库查不了就当作没有授权，别把本来能播的歌变成 500。
      const grant = await findActiveGrant(user.id, platform).catch(() => null);
      if (grant) {
        /*
         * 客户端没带 `vip`（历史/歌单里的老数据没存这个字段），或者带的是 false 但自己播不了 ——
         * 都补查一次歌曲详情。后一种不能直接信 `vip: false`：跨平台合并的曲目里，
         * `UnifiedTrack.vip` 是「各平台取 AND」，当前音源那个平台的版本可能其实要会员。
         * 查不到就按「不是 VIP」处理：宁可少借，也不要把非会员曲目记到别人账号上。
         * 自己能正常播放的普通歌曲不查（auto 模式下压根不会借）。
         */
        let isVipTrack = vipHint === true;
        if (!isVipTrack && (vipHint === undefined || ownCannotPlay)) {
          try {
            const detail = await catalog.loadTrack(request, user.id, platform, id);
            isVipTrack = detail?.vip === true;
          } catch {
            isVipTrack = false;
          }
        }

        // shared：VIP 歌曲无条件先借；auto：只在自己播不了 / 只能试听时才借。
        if (isVipTrack) {
          /*
           * 供方凭据读不出来（比如 CREDENTIAL_KEY 换过、库里那条解密失败）时
           * 不能让受方跟着报错 —— 退回自己的结果即可，共享本来就是「锦上添花」。
           */
          const ownerCookie = await loadStoredCookie(grant.ownerUserId, platform).catch(
            () => null,
          );
          if (ownerCookie) {
            try {
              const borrowed = await probeStream(platform, id, quality, ownerCookie);
              // 供方也只能试听的话就没有借的意义，保留自己那份结果。
              if (!borrowed.trial) {
                resolved = borrowed;
                streamCookie = ownerCookie;
                sharedBy = { userId: grant.ownerUserId, name: grant.ownerName };
              }
            } catch {
              // 供方也拿不到：保留自己的结果（可能还能试听），别把错误盖过去。
            }
          }
        }
      }
    }

    if (!resolved) {
      if (ownError) throw ownError;
      throw upstreamError('该歌曲在当前音质下没有可用播放地址（可能受版权或会员限制）', 404);
    }

    return {
      // 代理地址（相对路径）：音频字节经网关转发，浏览器不支持自定义请求头时用这条。
      url: createStreamUrl(platform, id, quality, streamCookie),
      // 直连地址：客户端自己去平台 CDN 拉流，服务器不占音频带宽。
      // 需要客户端能设置请求头（桌面/原生），或该平台不校验防盗链。
      direct: { url: resolved.url, headers: resolved.headers },
      quality,
      /*
       * 实际拿到的档位。与 `quality` 不一致就说明降级了 —— 前端据此把"为什么不能播"说清楚。
       * 别把 `quality`（请求值）当实情：那正是"选了无损、其实在听高品"这种错觉的来源。
       */
      actualQuality: resolved.quality,
      trial: resolved.trial,
      /** 这一条地址用的是谁分享的会员；为空 = 用的是自己的凭据。 */
      sharedBy,
    };
    },
  );

  /** 发现页：已启用平台的推荐、榜单与热门歌单。 */
  app.get<{ Querystring: { platforms?: string } }>('/api/discover/feed', async (request) => {
    const user = await requireUser(request);
    return catalog.discoverFeed(request, user.id, request.query.platforms);
  });

  /**
   * 电台续播：一次拿一批「没推过」的个性化曲目。
   *
   * `session` 是上次返回的会话号（首次不传）；`exclude` 是当前队列里的 `track.key`，
   * 逗号分隔，用来在会话丢失/换设备时接上去重；`limit` 默认 6、上限 10
   * （上游电台一批也就 3~5 首，这里只是个上限，不会为凑数反复打上游）。
   * 平台是否启用由前端按偏好判定（与搜索 / 发现页一致）：总开关或「首页推荐」
   * 能力被关掉的平台不会渲染电台卡片、也不会发起续播，网关这里不重复读偏好。
   */
  app.get<{
    Params: { platform: string };
    Querystring: { session?: string; limit?: string; exclude?: string };
  }>('/api/radio/:platform', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    const limit = Math.min(10, Math.max(1, Number(request.query.limit ?? 6) || 6));
    const exclude = String(request.query.exclude ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 200);
    return loadRadioBatch(request, user.id, platform, request.query.session, limit, exclude);
  });

  app.get<{ Querystring: { platform?: string } }>('/api/toplists', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(String(request.query.platform ?? ''));
    return { items: await catalog.loadToplists(request, user.id, platform) };
  });

  app.get<{ Params: { platform: string; id: string }; Querystring: { page?: string; limit?: string } }>(
    '/api/toplist/:platform/:id',
    async (request) => {
      const user = await requireUser(request);
      const platform = assertPlatform(request.params.platform);
      const page = Math.max(1, Number(request.query.page ?? 1) || 1);
      const limit = Math.min(200, Math.max(1, Number(request.query.limit ?? 100) || 100));
      return catalog.loadToplist(request, user.id, platform, request.params.id, page, limit);
    },
  );

  /** 平台歌单详情（目前用于 QQ 音乐的热门歌单进入查看）。 */
  app.get<{ Params: { platform: string; id: string }; Querystring: { page?: string; limit?: string } }>(
    '/api/collection/:platform/:id',
    async (request) => {
      const user = await requireUser(request);
      const platform = assertPlatform(request.params.platform);
      const page = Math.max(1, Number(request.query.page ?? 1) || 1);
      const limit = Math.min(200, Math.max(1, Number(request.query.limit ?? 100) || 100));
      return catalog.loadCollection(request, user.id, platform, request.params.id, page, limit);
    },
  );
}
