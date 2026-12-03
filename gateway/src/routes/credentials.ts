import type { FastifyInstance } from 'fastify';
import { badRequest } from '../lib/errors';
import { isPlatform, PLATFORM_LABEL, type Platform } from '../upstream/types';
import * as bind from '../services/bind';
import * as vault from '../services/credentials';
import { requireUser } from '../services/users';
import { revokePlatformShares } from '../services/vipShares';
import * as netease from '../upstream/netease';
import * as qq from '../upstream/qq';

function assertPlatform(value: string): Platform {
  if (!isPlatform(value)) throw badRequest('不支持的平台标识');
  return value;
}

export async function registerCredentialRoutes(app: FastifyInstance): Promise<void> {
  /** 服务端已保存的凭据列表。 */
  app.get('/api/credentials', async (request) => {
    const user = await requireUser(request);
    const items = await vault.listServerCredentials(user.id);
    return {
      items: items.map((item) => ({
        platform: item.platform,
        platformLabel: PLATFORM_LABEL[item.platform],
        profile: item.profile,
        status: item.status,
        lastError: item.last_error,
        updatedAt: new Date(item.updated_at).toISOString(),
      })),
    };
  });

  /** 开始扫码绑定。 */
  app.post<{ Body: { platform?: string; loginType?: string } }>('/api/bind/start', async (request) => {
    await requireUser(request);
    const platform = assertPlatform(String(request.body?.platform ?? ''));
    return bind.startBind(platform, request.body?.loginType);
  });

  /** 轮询扫码状态。 */
  app.get<{ Querystring: { platform?: string; identifier?: string; loginType?: string } }>(
    '/api/bind/poll',
    async (request) => {
      await requireUser(request);
      const platform = assertPlatform(String(request.query.platform ?? ''));
      return bind.pollBind(platform, String(request.query.identifier ?? ''), request.query.loginType);
    },
  );

  /** 提交扫码绑定结果：凭据统一加密入库。 */
  app.post<{ Body: { ticket?: string } }>('/api/bind/commit', async (request) => {
    const user = await requireUser(request);
    const ticket = String(request.body?.ticket ?? '');
    if (!ticket) throw badRequest('缺少绑定凭据');
    return bind.commitBind(user.id, ticket);
  });

  /** 释放扫码会话（手机端扫码会立刻断开 MQTT 长连接，不必空耗到超时）。 */
  app.delete<{ Querystring: { loginType?: string; identifier?: string } }>(
    '/api/bind/session',
    async (request) => {
      await requireUser(request);
      await bind.releaseBind(request.query.loginType, String(request.query.identifier ?? ''));
      return { ok: true };
    },
  );

  /**
   * 解绑服务端保存的凭据。
   *
   * 同时收回该平台的会员共享：解绑之后网关已经拿不到这份凭据，授权继续留着毫无意义；
   * 而重新绑定另一个账号时，旧授权还会悄悄指向新账号，所以必须一起清掉。
   * 先撤共享再删凭据：即便删凭据失败，也不会留下「换了账号还带着旧授权」的状态。
   */
  app.delete<{ Params: { platform: string } }>('/api/credentials/:platform', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    /*
     * 先删凭据、再撤授权：与 claimInvite 里对凭据行的 `for share` 锁配合，
     * 「解绑」与「领取」并发时不会留下一张指向空凭据的授权。
     */
    await vault.deleteServerCredential(user.id, platform);
    await revokePlatformShares(user.id, platform);
    return { ok: true };
  });

  /** 手动刷新凭据（QQ 音乐返回新凭据；网易云无刷新接口，仅校验当前状态）。 */
  app.post<{ Params: { platform: string } }>('/api/credentials/:platform/refresh', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);

    const refreshed = await vault.refreshServerCredential(user.id, platform);
    if (!refreshed) {
      /*
       * 两种失败要分开说，否则用户不知道该去绑定还是该重新扫码：
       *  - 库里没有凭据 → 让他去绑定；
       *  - 有凭据但上游没换出新的 → 只能重新扫码（凭据本身已经不被承认）。
       */
      const bound = await vault.hasServerCredential(user.id, platform);
      return {
        valid: false,
        message: bound ? '上游没有换出新凭据，请重新扫码登录' : '该平台尚未在服务器保存凭据',
      };
    }
    return { valid: true, profile: refreshed.profile };
  });

  /** 校验当前凭据是否仍然可用。 */
  app.get<{ Params: { platform: string } }>('/api/credentials/:platform/status', async (request) => {
    const user = await requireUser(request);
    const platform = assertPlatform(request.params.platform);
    const cookie = await vault.resolveCookie(platform, user.id);
    if (!cookie) return { bound: false, valid: false };

    if (platform === 'qq') {
      let expired: boolean;
      try {
        expired = await qq.checkExpired(cookie);
      } catch {
        // 上游不可用：别把它当成"凭据失效"，更别顺手刷新。
        return { bound: true, valid: false };
      }
      if (!expired) return { bound: true, valid: true };

      /*
       * 上游说这份凭据不被认 —— 先别急着报失效，刷新一次再说：能换出一份可用的就自愈了，
       * 换不出来再如实报失效（前端会提示重新扫码）。
       */
      const refreshed = await vault.refreshServerCredential(user.id, platform).catch(() => null);
      if (!refreshed) return { bound: true, valid: false };
      const stillExpired = await qq.checkExpired(refreshed.cookie).catch(() => true);
      return { bound: true, valid: !stillExpired, profile: refreshed.profile };
    }
    const profile = await netease.loginProfile(cookie).catch(() => null);
    return { bound: true, valid: profile !== null, profile: profile ?? undefined };
  });
}
