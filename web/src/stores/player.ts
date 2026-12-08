import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { musicApi } from '@/api';
import type { LyricResult, PlayResolveResult } from '@/api/types';
import {
  PREMIUM_QUALITIES,
  qualityLabel,
  type Platform,
  type Quality,
  type TrackSource,
  type UnifiedTrack,
  type VipShareMode,
} from '@/api/types';
import { useToast } from '@/composables/useToast';
import { useLibraryStore } from './library';

export type RepeatMode = 'off' | 'all' | 'one';
/** 面向界面的播放模式：把底层的「循环开关」与「随机开关」合成一个列表。 */
export type PlayMode = 'order' | 'all' | 'one' | 'shuffle';

/**
 * 取流方式，按平台分别设置：
 *   auto   智能：直连优先，被 CDN 拒绝时自动改用网关中转，并记住这个平台；
 *   direct 直连：始终从平台 CDN 取流，不通就直接失败，不偷偷回退；
 *   proxy  中转：始终经网关转发，用服务器带宽换稳定。
 */
export type RouteMode = 'auto' | 'direct' | 'proxy';

/**
 * 一条由「一起听」房间提供的 CDN 直链（用的是房间内另一方的会员权益）。
 *
 * 只有直链，没有凭据：地址本身自带授权（网易云的 `auth`、QQ 的 `vkey`），
 * 所以共享它不等于共享账号。
 */
export interface SharedStream {
  url: string;
  /** 直连需要的请求头。浏览器改不了 `Referer`，实测这两个平台的 CDN 并不校验它。 */
  headers?: Record<string, string>;
  /** 只拿到试听片段（提供方自己也没权限）。 */
  trial?: boolean;
  /** 提供方实际拿到的档位。 */
  quality?: Quality;
}

/**
 * 共享地址的提供者。返回 `null` 表示「这首没有可用的共享地址」，退回自己的解析。
 *
 * 由 room store 注入：它持有 `room-source` 事件带来的地址，也知道当前这一平台是不是在借别人的会员。
 */
export type SharedSourceProvider = (platform: Platform, trackKey: string) => SharedStream | null;

/** 正在听的电台（私人 FM / QQ 猜你喜欢）。它不是一份歌单，而是会不断往下补的流。 */
export interface RadioState {
  platform: Platform;
  /** 网关的电台会话号：服务端据此记住「已经推过哪些歌」。 */
  session: string;
  /** 正在请求下一批，挡住 250ms 一拍的 timeupdate 打出并发请求。 */
  loading: boolean;
  /** 电台流是否仍激活（只有 stopRadio 会结束）；空批次不关闭电台，改用冷却重试。 */
  hasMore: boolean;
}

interface PersistedPlayerState {
  volume: number;
  quality: Quality;
  repeat: RepeatMode;
  shuffle: boolean;
  preferredPlatform: Platform | null;
  /** 直连失败过的平台：这些平台后续直接走网关代理，不再重试直连。 */
  proxyOnly?: Platform[];
  /** 各平台的取流方式；旧存档没有这一项，按 auto（智能）处理。 */
  routeMode?: Partial<Record<Platform, RouteMode>>;
  /** 各平台播放 VIP 歌曲时用谁的会员；旧存档没有这一项，按 auto（自动）处理。 */
  vipShareMode?: Partial<Record<Platform, VipShareMode>>;
  /** 上次的播放现场：队列、听到第几首、听到哪儿了（秒）。 */
  queue?: UnifiedTrack[];
  index?: number;
  position?: number;
  /**
   * 上次的电台现场：只在电台仍激活时写入，退出电台会立刻删掉，刷新后不会复活。
   * 老版本用的键名是 `radio`，那批存档可能停留在「已退出」状态，一律不再读取。
   */
  radioLive?: { platform: Platform; session: string };
}

const STORAGE_KEY = 'sakura.player';
/** 落盘保留的队列上限（Android 端的 PlaybackSessionStore 用的是同一个数）。 */
const MAX_PERSISTED_QUEUE = 200;
/**
 * 只剩最后一首时才补下一批：首页那 3 首（QQ 是 5 首）要按顺序放完，
 * 别刚点开就打请求。留一整首歌的时间给网络，足够接上、不会断歌。
 */
const RADIO_REFILL_AHEAD = 0;
/** 续播失败后的冷却：别让 timeupdate 每 250ms 就重试一次，把上游打进风控。 */
const RADIO_RETRY_MS = 20_000;

/**
 * 队列太长时只留当前曲目附近的一段。
 *
 * 与 Android 端同样的取舍：偏好里塞几百首歌会让每次启动的解析变慢，
 * 而真正要「续上」的只有当前这一首和它前后的邻居。直接砍掉尾部会把正在听的
 * 那首一起砍掉，所以按当前下标取窗口。
 */
function capQueue(queue: UnifiedTrack[], index: number): { queue: UnifiedTrack[]; index: number } {
  if (queue.length <= MAX_PERSISTED_QUEUE) return { queue, index };

  const at = Math.min(Math.max(0, index), queue.length - 1);
  const half = Math.floor(MAX_PERSISTED_QUEUE / 2);
  const start = Math.min(Math.max(0, at - half), queue.length - MAX_PERSISTED_QUEUE);
  return { queue: queue.slice(start, start + MAX_PERSISTED_QUEUE), index: at - start };
}

function loadPersisted(): Partial<PersistedPlayerState> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<PersistedPlayerState>;
  } catch {
    return {};
  }
}

/**
 * 只从落盘里抹掉电台现场，不动队列与进度。
 *
 * 「退出电台」必须同步生效：队列 watch 与 2 秒一次的 persistSoon 都不会因为
 * radio 变成 null 而立刻写盘，等用户刷新时那份现场还在，重启又被当成电台恢复。
 * 也不能直接调 persist() —— 一起听期间落盘是暂停的，且它会把房间队列写进个人现场。
 */
function clearPersistedRadio(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const state = JSON.parse(raw) as Record<string, unknown>;
    if (!('radioLive' in state) && !('radio' in state)) return;
    delete state.radioLive;
    delete state.radio; // 老键名一并清掉，免得旧存档以后又被读回来
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 存储被禁用或内容被改坏：内存里的电台已经停了，下次写盘会覆盖它。
  }
}

/** 按用户偏好挑选音源：优先用户手动指定的平台，其次歌曲自带的第一个音源。 */
function pickSource(track: UnifiedTrack, preferred: Platform | null): TrackSource | null {
  if (preferred) {
    const matched = track.sources.find((source) => source.platform === preferred);
    if (matched) return matched;
  }
  return track.sources[0] ?? null;
}

/**
 * 把「解析播放地址」的失败分类。
 *
 * 网关在歌曲没有可用地址（版权 / 会员限制）时会返回 404 `upstream_error`；未绑定账号是
 * 428。这些都属于「这首在这个账号下播不了」。5xx 与网络错误（没有 status）算临时失败。
 * 401（会话过期）也不该被当成播不了——那是登录态的问题。
 */
function classifyResolveError(caught: unknown): 'unplayable' | 'transient' {
  const status = (caught as { status?: number } | null)?.status;
  if (typeof status !== 'number' || status === 401) return 'transient';
  return status >= 400 && status < 500 ? 'unplayable' : 'transient';
}

export const usePlayerStore = defineStore('player', () => {
  const persisted = loadPersisted();
  const toast = useToast();

  let audio: HTMLAudioElement | null = null;

  const queue = ref<UnifiedTrack[]>([]);
  const index = ref(-1);
  /** 非空 = 这份队列是电台流，快见底时会自动续歌，且不循环回旧歌。 */
  const radio = ref<RadioState | null>(null);
  const playing = ref(false);
  /**
   * 每次**真正出声**就 +1（`playing` 事件：缓冲结束、音频时钟开始走）。
   *
   * `playing` 在 `play` 事件就置 true 了，那只是「已请求播放」；用来上报状态的话，
   * 起播那一刻的锚点会提前到缓冲开始之前，跟随端据此推算就会一直快半拍到一拍。
   * 多设备上报监听这个计数，在真正出声后再补报一次准确的位置。
   */
  const playbackStarts = ref(0);
  const loading = ref(false);
  const error = ref('');
  /**
   * 最近一次播放失败的分类信号。
   *
   * 「一起听」用它判断某首歌是不是**确定性播不了**（无音源 / 版权或会员限制 / 只能试听），
   * 从而让全员跳过；网络抖动、5xx 之类归为 transient，绝不能被当成「播不了」而跳歌。
   * 每次失败都换一个新对象，订阅方靠它触发。
   */
  const lastFailure = ref<{ key: string; kind: 'unplayable' | 'transient'; at: number } | null>(null);

  function markFailure(key: string, kind: 'unplayable' | 'transient'): void {
    lastFailure.value = { key, kind, at: Date.now() };
  }

  /** 本会话里确定性播不了的歌：切歌时跳过，别卡在它身上。 */
  const unplayableKeys = new Set<string>();

  /** 刚试的这首是不是「确定性播不了」，切歌循环据此决定要不要继续往后试。 */
  function failedUnplayable(key: string | undefined): boolean {
    if (!key || !error.value) return false;
    const failure = lastFailure.value;
    return failure?.kind === 'unplayable' && failure.key === key;
  }

  /**
   * 「一曲播完」的接管口。
   *
   * 返回 `true` 表示已处理，播放器不再自行切下一首。「一起听」用它把握手交给服务端
   * （上报 `ended` 由权威队列统一切歌），避免两端各切各的。
   */
  let endHandler: (() => boolean) | null = null;
  /**
   * 「房间是否真的接管了本机播放」的判定，由 room store 传入。
   *
   * 坑：room.init() 在**登录后无条件**调用 setEndHandler，所以 endHandler 只要登录了
   * 就非 null；它内部才判断 active。以前续播直接判 `endHandler` 是否存在，
   * 等于把所有本机电台的续播全挡死了 —— 表现就是「到最后一首点下一首没反应」。
   */
  let endActive: (() => boolean) | null = null;
  /**
   * 「这个平台还允许听电台吗」由应用外壳注入（读平台开关偏好）。
   * 不直接在 player 里 import preferences：它经 auth store 又反过来引用 player，
   * 会形成模块初始化环 —— 和 endActive 一样用注入更稳。
   */
  let radioPlatformAllowed: ((platform: Platform) => boolean) | null = null;
  /** 上次发起续播的时刻；成功清零，失败留作冷却。 */
  let radioRetryAt = 0;
  /** 续播提示的节流：timeupdate 每 250ms 一拍，别把 toast 刷屏。 */
  let radioErrorAt = 0;
  /** 正在进行的续播；点「下一首」时若在途就复用它，别重复发也别直接停。 */
  let radioInFlight: Promise<number> | null = null;
  /** 已经播到队尾、正在等续播：补歌回来后要自动接着播，否则会停在最后一首。 */
  let radioTailStopped = false;
  /** 房间接管期间暂存的个人电台：退房后接着续，而不是把歌追加到房间队列里。 */
  let pausedRadio: RadioState | null = null;

  function setEndHandler(handler: (() => boolean) | null, isActive?: () => boolean): void {
    endHandler = handler;
    endActive = isActive ?? null;
  }

  /** 只有房间席位真的接管本机播放时才为真。 */
  function roomControlsPlayback(): boolean {
    return Boolean(endHandler && endActive?.());
  }

  /** 注入平台开关判定：关掉的平台连一次续播请求都不该再发出去。 */
  function setRadioPlatformGuard(guard: (platform: Platform) => boolean): void {
    radioPlatformAllowed = guard;
  }

  /**
   * 平台在设置里被停用（含刷新后从存档恢复的电台）：就地结束电台流，
   * 返回 true 表示调用方应立刻停手，别再排重试或打请求。
   */
  function stopRadioIfBlocked(): boolean {
    const state = radio.value;
    if (!state || !radioPlatformAllowed || radioPlatformAllowed(state.platform)) return false;
    stopRadio();
    return true;
  }

  /**
   * 房间接管时把个人电台收起来、退房后恢复。
   *
   * 不能再挂在 setEndHandler 的调用时机上（它登录后就装好了，早于用户点电台），
   * 改为由 maybeRefill 每拍按真实状态同步。
   */
  function syncRadioPause(): void {
    const taken = roomControlsPlayback();
    if (taken && radio.value) {
      pausedRadio = { ...radio.value, loading: false };
      radio.value = null;
    } else if (!taken && !radio.value && pausedRadio) {
      radio.value = { ...pausedRadio, loading: false };
      pausedRadio = null;
    }
  }

  /**
   * 浏览器的自动播放策略（`NotAllowedError`）：页面还没有过用户交互就不给出声。
   *
   * **这不是播放失败**，而是一次「待兑现的播放意图」。最典型的触发场景恰恰是「一起听」：
   * 通过邀请链接进来、或刷新后自动回房时，用户一个手势都还没给过，此时镜像要播放就必然被拒。
   * 所以不报错、不弹英文原文，只记下来，等用户第一次碰页面时补上。
   */
  let autoplayPending = false;
  /** 提示只弹一次：镜像节拍每 200ms 会重试一次 play()，不能每轮都弹。 */
  let autoplayNoticeShown = false;
  let gestureUnlockArmed = false;

  function isAutoplayBlocked(caught: unknown): boolean {
    return (
      typeof DOMException !== 'undefined' &&
      caught instanceof DOMException &&
      caught.name === 'NotAllowedError'
    );
  }

  /** 等用户第一次与页面交互（点一下 / 按一下键）时，把本该在放的那首续上。 */
  function armGestureUnlock(): void {
    if (gestureUnlockArmed) return;
    gestureUnlockArmed = true;

    const retry = (): void => {
      document.removeEventListener('pointerdown', retry, true);
      document.removeEventListener('keydown', retry, true);
      gestureUnlockArmed = false;
      if (!autoplayPending) return;
      autoplayPending = false;
      const element = audio;
      // 用户可能在这期间自己按了暂停、或切了歌：那就别再自作主张地响起来。
      if (!element?.src || !element.paused) return;
      void element.play().catch(() => undefined);
    };

    // 捕获阶段监听：别人的 handler 调了 stopPropagation 也拦不住这次补救。
    document.addEventListener('pointerdown', retry, true);
    document.addEventListener('keydown', retry, true);
  }

  function noteAutoplayBlocked(): void {
    autoplayPending = true;
    if (!autoplayNoticeShown) {
      autoplayNoticeShown = true;
      toast.info('浏览器阻止了自动播放，点一下页面即可继续');
    }
    armGestureUnlock();
  }

  /** 明确暂停 / 停止 / 真正出声之后，这条待兑现的意图就作废了。 */
  function dropAutoplayIntent(): void {
    autoplayPending = false;
    autoplayNoticeShown = false;
  }

  /** `play()` / `toggle()` 的失败收尾：自动播放被拦走上面的路，其它错误照旧报出来。 */
  function handlePlayRejection(caught: unknown): void {
    if (isAutoplayBlocked(caught)) {
      noteAutoplayBlocked();
      return;
    }
    const message = caught instanceof Error ? caught.message : '播放失败';
    error.value = message;
    toast.error(message);
  }
  const currentTime = ref(0);
  /**
   * 逐字歌词用的高精度时间：`timeupdate` 约 250ms 才来一次，字级进度必须
   * 直接读 audio.currentTime。不把 audio 元素暴露出去，播放器封装边界不变。
   */
  function preciseTime(): number {
    return audio?.currentTime ?? currentTime.value;
  }
  const duration = ref(0);
  const volume = ref(typeof persisted.volume === 'number' ? persisted.volume : 0.8);
  const muted = ref(false);
  const quality = ref<Quality>(persisted.quality ?? 'high');
  /**
   * 实际拿到的档位，可能比选的低。
   *
   * `quality` 是「用户选的」，这个是「真正听到的」—— 平台可能因为"这首歌没这档"或
   * "账号没权限"降级；两者不一致时界面必须把原因说出来（见 `qualityNotice`）。
   */
  const actualQuality = ref<Quality | null>(null);
  /** 用户主动换档引起的那次降级要明确提示一次；自动切歌不弹，免得每首都弹一遍。 */
  let announceQualityGap = false;
  const repeat = ref<RepeatMode>(persisted.repeat ?? 'all');
  const shuffle = ref(persisted.shuffle ?? false);
  const preferredPlatform = ref<Platform | null>(persisted.preferredPlatform ?? null);
  /** 直连被拒过的平台，之后一律走代理，避免每次播放都先失败一次。 */
  const proxyOnly = ref<Platform[]>(persisted.proxyOnly ?? []);
  /** 各平台的取流方式，缺省即智能（= 改动之前的行为）。 */
  const routeMode = ref<Partial<Record<Platform, RouteMode>>>(persisted.routeMode ?? {});
  /** 各平台 VIP 歌曲的鉴权偏好，缺省自动（自己播不了才借）。 */
  const vipShareMode = ref<Partial<Record<Platform, VipShareMode>>>(
    persisted.vipShareMode ?? {},
  );
  const lyric = ref<LyricResult>({ lrc: '', trans: '', roma: '' });
  const lyricLoading = ref(false);
  const expanded = ref(false);
  /** 当前歌曲是否只能听到试听片段（受版权/会员限制）。 */
  const trial = ref(false);

  /** 本次播放是否正在用直连地址；失败时据此决定要不要回退。 */
  const usingDirect = ref(false);
  /**
   * 当前这一首用的是不是「一起听」里对方提供的会员地址。
   *
   * 界面靠它常驻说明「这首为什么能播」——否则用户既不知道为什么突然能听无损，
   * 也判断不出共享到底生效没有。
   */
  const usingShared = ref(false);
  /**
   * 账号级会员共享：这一首实际用的是谁分享的会员；`null` = 自己的凭据。
   *
   * 与 `usingShared`（一起听房间里的共享地址）是两套：这里由**网关**在
   * `/api/play/resolve` 里判断并回传，客户端只负责显示，不参与取流决策。
   */
  const sharedBy = ref<{ userId: string; name: string } | null>(null);
  /**
   * 一起听会员共享：房间把「别人解析好的直链」从这里递进来。
   *
   * 用回调而不是把地址塞进 store 状态：地址的生命周期由房间那边管（它有事件、知道什么时候失效），
   * 播放器只在每次起播时问一句「这首有共享地址吗」，拿到就用、拿不到就自己解析。
   */
  let sharedSourceProvider: SharedSourceProvider | null = null;

  function setSharedSourceProvider(fn: SharedSourceProvider | null): void {
    sharedSourceProvider = fn;
  }


  /** 回退所需的代理地址，仅在一次播放周期内有效。 */
  let directFallback: { proxy: string; platform: Platform } | null = null;

  /**
   * 下一次「设好 src」之后要从第几秒起播。
   *
   * 必须与 `currentTime` 分开：`currentTime` 是界面上「这首放到哪儿了」的实时回显，
   * 由 timeupdate 每 250ms 写一次；而它表达的是**下一次加载**的起播位置。
   * 两者曾共用同一个引用，于是切歌会这样翻车：解析新地址要等网络，这段时间旧音频还在响，
   * 一次 timeupdate 就把 2:01 写了回来，等新歌的 src 设好就从这个位置起播了。
   * 换句话说，「新歌从上一首的进度开始」是否发生，取决于那次请求有没有跨过 250ms 的节拍 ——
   * 所以才表现得时有时无。切歌一律显式置 0，只有「恢复现场 / 换音质 / 换音源」才带值。
   */
  let pendingSeek = 0;

  /**
   * 是否正在为一段新地址做解析（`start()` 里那次网络请求）。
   *
   * 这段时间音频元素上还是**上一首**，它报的进度既不属于当前曲目，也不该被写回：
   * 界面会显示旧进度，`persist()` 还会把旧位置记到新曲目名下（下次打开就从那儿续播）。
   */
  let resolvingSource = false;

  /**
   * 每次加载递增的令牌。
   *
   * 解析地址要等网络，期间用户可能又点了另一首：只有最后一次请求的结果能落到元素上，
   * 否则先发后到的那次会把新歌的 src 覆盖成旧歌（点得快时表现为「播的不是点的那首」）。
   */
  let loadToken = 0;

  /** 音频元素上**当前真的装着**的那首（解析失败时它还是上一首）。 */
  let loadedKey: string | null = null;

  const current = computed<UnifiedTrack | null>(() => queue.value[index.value] ?? null);
  const activeSource = computed<TrackSource | null>(() =>
    current.value ? pickSource(current.value, preferredPlatform.value) : null,
  );

  /**
   * 播不到所选档位时的解释。
   *
   * 三种情况必须分开说 —— 笼统一句「降级了」没用，用户要知道是"这首歌没有"还是"你的账号没权限"：
   *   1. `qualities` 里没有这一档 → 这首歌压根没有这份文件（最确定的一种；
   *      在设置里选了某档、再播一首没这档的歌时就会碰到）；
   *   2. 有这一档，但曲目是会员/付费资源（`vip`）→ 需要会员或购买；
   *   3. 有这一档、也不是 vip —— 平台这次没给（上游的临时限制）。
   *
   * 档位名按平台取（`qualityLabel`），与选择器显示的名字保持同一套，别一个说「HQ」一个说「极高」。
   * 音频本身的失败（网络、上游挂了）不走这里，那种由 `error` 负责。
   */
  const qualityNotice = computed(() => {
    const wanted = quality.value;
    const actual = actualQuality.value;
    if (!actual || actual === wanted) return '';
    const platform = activeSource.value?.platform;
    const wantedLabel = qualityLabel(wanted, platform);
    const actualLabel = qualityLabel(actual, platform);
    const available = current.value?.qualities;
    if (available && !available.includes(wanted)) {
      return `这首歌没有「${wantedLabel}」，已用「${actualLabel}」播放`;
    }
    /*
     * 高级档（高清臻音 / 超清母带 / 沉浸环绕声）先判：档位确实存在、平台就是不给，
     * 两家的共同原因都是"要对应等级的会员"（QQ 回 result=104003，网易云直接不给地址）。
     * 排在 `vip` 前面是因为它更具体 —— 这类歌多半也标着付费，但真正拦住你的是等级。
     */
    if (PREMIUM_QUALITIES.includes(wanted)) {
      return `「${wantedLabel}」需要对应等级的会员，当前账号没有这一档，已用「${actualLabel}」播放`;
    }
    if (current.value?.vip) {
      return `「${wantedLabel}」需要会员或购买后才能播放，已用「${actualLabel}」播放`;
    }
    return `平台没有提供「${wantedLabel}」，已用「${actualLabel}」播放`;
  });
  const progress = computed(() => (duration.value > 0 ? currentTime.value / duration.value : 0));
  // 电台还能续歌时，「下一首」永远可用 —— 最后一首后面不是终点。
  const hasNext = computed(() => queue.value.length > 1 || Boolean(radio.value));

  /*
   * 恢复上次的播放现场。
   *
   * 只把队列与位置摆好，**不自动出声**：浏览器会拦截自动播放，用户多半也不希望
   * 一进页面就被吵。界面显示「那首歌 + 停在原处的进度」，点一下播放就从那儿续上
   * （见 start() 里对 pendingSeek 的处理）。
   */
  if (Array.isArray(persisted.queue) && persisted.queue.length > 0) {
    queue.value = persisted.queue;
    index.value =
      typeof persisted.index === 'number' && persisted.index >= 0 && persisted.index < persisted.queue.length
        ? persisted.index
        : 0;
    currentTime.value = typeof persisted.position === 'number' && persisted.position > 0 ? persisted.position : 0;
    // 起播位置交给 pendingSeek：所有入口里只有「恢复现场」一开始就该带着它。
    pendingSeek = currentTime.value;
    // 音频元数据还没加载，先用曲目自带时长把进度条撑住，免得显示成 0:00。
    const restored = queue.value[index.value];
    if (restored) duration.value = restored.durationMs / 1000;
  }

  // 电台现场跟着队列一起回来：队列里的歌还在，快放完时就能接着自动续。
  // 只读 radioLive —— 退出电台时这个键会被立刻删掉，刷新后就是普通队列，不会复活。
  if (persisted.radioLive?.platform && Array.isArray(persisted.queue) && persisted.queue.length > 0) {
    radio.value = {
      platform: persisted.radioLive.platform,
      session: persisted.radioLive.session ?? '',
      loading: false,
      // 是否还能续只看「电台是否存在」：旧版本存过 hasMore: false 会把电台钉死，
      // 一律按可续恢复，空批次交给冷却重试。
      hasMore: true,
    };
  }

  /**
   * 进度在播放中每 250ms 变一次，不能跟着写盘 —— 攒一会儿再落一次。
   * 队列与切歌这些不频繁的变化走下面的 watch，立刻写。
   */
  let persistTimer: number | undefined;

  /**
   * 暂停落盘。
   *
   * 「一起听」房间期间，播放器被房间队列接管；若不暂停落盘，房间的队列与进度会把
   * 用户的个人播放现场（`sakura.player`）覆盖掉，退出房间后就「续不上」自己原本在听的东西。
   * 退出房间恢复现场后再打开。
   */
  let persistencePaused = false;

  function setPersistencePaused(value: boolean): void {
    persistencePaused = value;
  }

  function persistSoon(): void {
    if (persistencePaused || persistTimer !== undefined) return;
    persistTimer = window.setTimeout(() => {
      persistTimer = undefined;
      persist();
    }, 2_000);
  }

  function persist(): void {
    if (persistencePaused) return;
    const capped = capQueue(queue.value, index.value);
    const state: PersistedPlayerState = {
      volume: volume.value,
      quality: quality.value,
      repeat: repeat.value,
      shuffle: shuffle.value,
      preferredPlatform: preferredPlatform.value,
      proxyOnly: proxyOnly.value,
      routeMode: routeMode.value,
      vipShareMode: vipShareMode.value,
      queue: capped.queue,
      index: capped.index,
      position: currentTime.value,
      radioLive: radio.value
        ? {
            platform: radio.value.platform,
            session: radio.value.session,
          }
        : undefined,
    };

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // 存储被禁用或写满（队列是最大的一块）：退化成只留偏好，别让播放本身受影响。
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, queue: undefined }));
      } catch {
        // 连偏好都写不进去就算了。
      }
    }
  }

  // 队列或当前曲目一变就立刻落盘：这些变化不频繁，而丢了就「续不上」了。
  watch(
    () => [queue.value, index.value] as const,
    () => persist(),
  );

  /*
   * 队列/下标变化也检查一次续播：暂停在最后一首、跳歌、或 timeupdate 还没来时，
   * 光靠音频事件会漏掉触发。maybeRefill 自带冷却与在途去重，重复调用没有副作用。
   */
  watch([() => queue.value.length, () => index.value], () => maybeRefill());

  /** 记下「这个平台直连不通」，后续直接走代理。 */
  function rememberProxyOnly(platform: Platform): void {
    if (proxyOnly.value.includes(platform)) return;
    proxyOnly.value = [...proxyOnly.value, platform];
    persist();
  }

  /**
   * 清掉「直连不通」的记录，让所有平台重新尝试直连。
   *
   * 这个判断会被持久化，而触发它的原因常常是一次性的：
   * 当时网络不通、上游临时改策略、页面一度跑在 http 下（CDN 直链被判混合内容）……
   * 没有出口的话，那一次失败会把平台永久钉在网关中转上，用户也看不出差别。
   */
  function resetProxyOnly(): void {
    if (proxyOnly.value.length === 0) return;
    proxyOnly.value = [];
    persist();
  }

  /** 某个平台当前的取流方式；没设过就是智能。 */
  function routeModeOf(platform: Platform): RouteMode {
    return routeMode.value[platform] ?? 'auto';
  }

  /**
   * 改某个平台的取流方式。
   *
   * 从「中转」切回智能 / 直连时要顺手清掉这个平台的直连失败记录：
   * 那条记录的含义是「直连被拒过，别再试了」，而用户此刻说的正是「再试一次」。
   * 不清的话，选了「直连」也还是走中转，看着像设置没生效。
   */
  function setRouteMode(platform: Platform, mode: RouteMode): void {
    routeMode.value = { ...routeMode.value, [platform]: mode };
    if (mode !== 'proxy' && proxyOnly.value.includes(platform)) {
      proxyOnly.value = proxyOnly.value.filter((item) => item !== platform);
    }
    persist();
  }

  /**
   * 某个平台播放 VIP 歌曲时用谁的会员；没设过就是自动（自己播不了才借）。
   *
   * 只对 VIP 歌曲有意义：普通歌曲无论选什么，网关都只用登录用户自己的凭据。
   */
  function vipShareModeOf(platform: Platform): VipShareMode {
    return vipShareMode.value[platform] ?? 'auto';
  }

  /** 改某个平台的 VIP 鉴权偏好。只影响下一次起播（正在播的这一首不会中途换账号）。 */
  function setVipShareMode(platform: Platform, mode: VipShareMode): void {
    vipShareMode.value = { ...vipShareMode.value, [platform]: mode };
    persist();
  }

  function ensureAudio(): HTMLAudioElement {
    if (audio) return audio;
    const element = new Audio();
    element.preload = 'metadata';
    element.volume = volume.value;

    element.addEventListener('timeupdate', () => {
      // 电台续播按「队列还剩几首」判断，与音频进度无关，解析新地址期间也照常检查。
      maybeRefill();
      // 解析新地址期间，这个元素上还挂着上一首：它报的进度不算数。
      if (resolvingSource) return;
      currentTime.value = element.currentTime;
      // 这个事件每 250ms 就来一次：攒着写盘，别让 localStorage 跟着这个频率抖。
      persistSoon();
    });
    element.addEventListener('loadedmetadata', () => {
      duration.value = Number.isFinite(element.duration) ? element.duration : 0;
    });
    element.addEventListener('play', () => {
      playing.value = true;
      // 真正出声了：那条「待自动续播」的意图已经兑现，清掉它（也让下次拦截能再提示一次）。
      dropAutoplayIntent();
    });
    element.addEventListener('pause', () => {
      playing.value = false;
      /*
       * 暂停时也要收掉「加载中」。
       *
       * `waiting`（缓冲）会把 loading 点起来，而清掉它的只有 `playing` —— 一旦在缓冲
       * 真正出声之前就暂停，`playing` 就永远不会来了，播放键会一直转圈。
       * 这条路径真实存在：恢复播放现场是「先 play 再立刻 pause」（见一起听的退房收尾），
       * 以及用户在卡顿时按暂停。
       */
      loading.value = false;
    });
    element.addEventListener('waiting', () => {
      loading.value = true;
    });
    element.addEventListener('playing', () => {
      loading.value = false;
      playbackStarts.value += 1;
    });
    element.addEventListener('ended', () => {
      // 「一起听」接管时（返回 true）由房间统一切歌，不走本地逻辑。
      if (endHandler?.()) return;
      if (repeat.value === 'one') {
        element.currentTime = 0;
        void element.play();
        return;
      }
      next(true);
    });
    element.addEventListener('error', () => {
      loading.value = false;
      playing.value = false;
      if (!element.src) return;

      /**
       * 直连被拒（CDN 校验 Referer 或绑定了请求 IP）时自动回退到网关代理，
       * 并记住该平台，避免每次播放都先失败一次。可用性优先，带宽次之。
       *
       * 只在「一个字节都没加载出来」时才认定为直连不可用：中途断网、解码失败等
       * 偶发错误不该让这个平台被永久标记为走代理。
       */
      if (usingDirect.value && directFallback && element.readyState === 0) {
        const { proxy, platform } = directFallback;
        usingDirect.value = false;
        directFallback = null;
        rememberProxyOnly(platform);
        loading.value = true;
        error.value = '';
        element.src = proxy;
        void element.play().catch(() => {
          loading.value = false;
        });
        toast.info('该平台无法直连，已自动切换为网关中转');
        return;
      }

      /*
       * 直连模式下没有回退地址（directFallback 为 null），失败就是失败 ——
       * 这时必须说清原因，否则用户只看到「加载失败」，不知道是自己把取流方式设成了直连。
       */
      error.value =
        usingDirect.value && !directFallback
          ? '直连失败：该平台当前取流方式是「直连」，不会自动改走中转。可在设置里改成「智能」或「中转」'
          : '音频加载失败，可尝试在播放条上切换音源';
      toast.error(error.value);
    });

    audio = element;
    return element;
  }

  /** 浏览器媒体控件（Chrome 媒体中心、系统媒体键）的按钮。只登记一次。 */
  let mediaSessionReady = false;
  function setupMediaSession(): void {
    if (!('mediaSession' in navigator) || mediaSessionReady) return;
    mediaSessionReady = true;
    const session = navigator.mediaSession;
    const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler): void => {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // 个别浏览器只支持一部分动作。
      }
    };
    bind('play', () => play());
    bind('pause', () => pause());
    bind('previoustrack', () => void prev());
    bind('nexttrack', () => void next());
  }

  watch(playing, (value) => {
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = value ? 'playing' : 'paused';
  });

  function updateMediaSession(track: UnifiedTrack | null): void {
    if (!('mediaSession' in navigator)) return;
    setupMediaSession();
    if (!track) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artists.map((item) => item.name).join(' / '),
      album: track.album.name,
      artwork: track.album.cover ? [{ src: track.album.cover, sizes: '300x300' }] : [],
    });
  }

  async function loadLyric(track: UnifiedTrack, source: TrackSource | null): Promise<void> {
    if (!source) return;
    lyricLoading.value = true;
    lyric.value = { lrc: '', trans: '', roma: '' };
    try {
      lyric.value = await musicApi.lyric(source.platform, source.id);
    } catch {
      lyric.value = { lrc: '', trans: '', roma: '' };
    } finally {
      lyricLoading.value = false;
    }
  }

  /** 已补全过的歌曲详情，避免反复播放同一首时重复请求。 */
  const metadataCache = new Map<string, UnifiedTrack>();

  /**
   * 补全歌手 / 专辑的跳转信息，以及**音质档位清单**。
   *
   * 收藏、自建歌单、播放历史里的歌曲是网关按文本存的（只留歌手名与专辑名），
   * 读回来缺少 `id` / `platform`，播放页里的歌手与专辑就退化成不可点的纯文字。
   *
   * 档位同理：网易云的搜索与歌单结果只带基础档，高级档（高清臻音 / 超清母带 / 沉浸环绕声）
   * 只有单曲详情里的 `privilege.maxBrLevel` 才知道 —— 不补一次的话，明明有母带的歌，
   * 音质面板只会列出三档（网关用 `qualitiesComplete: false` 告诉我们这份清单不全）。
   *
   * 这里在播放时按需拉一次单曲详情，只补不覆盖，失败也不影响播放。
   */
  async function enrichMetadata(track: UnifiedTrack, position: number): Promise<void> {
    const source = track.sources[0];
    if (!source) return;

    const needArtists = track.artists.some((item) => !item.id || !item.platform);
    const needAlbum = !track.album.id || !track.album.platform;
    const needQualities = track.qualitiesComplete !== true;
    if (!needArtists && !needAlbum && !needQualities) return;

    const cacheKey = `${source.platform}:${source.id}`;
    let detail = metadataCache.get(cacheKey);
    if (!detail) {
      try {
        detail = (await musicApi.track(source.platform, source.id)).track;
        if (metadataCache.size > 200) metadataCache.clear();
        metadataCache.set(cacheKey, detail);
      } catch {
        return; // 补全失败无关紧要，静默忽略
      }
    }

    // 期间可能已经切歌或换了队列，确认这个下标上还是同一首才写回。
    const target = queue.value[position];
    if (!target || target.key !== track.key) return;

    if (needArtists && detail.artists.some((item) => item.id && item.platform)) {
      target.artists = detail.artists;
    }
    if (needAlbum && detail.album.id) {
      target.album = { ...target.album, id: detail.album.id, platform: detail.album.platform };
    }
    if (needQualities && detail.qualities) {
      target.qualities = detail.qualities;
      target.qualitySizes = detail.qualitySizes;
      // 标记成完整，免得后面每播一次都再补一次详情。
      target.qualitiesComplete = true;
    }
  }

  /**
   * 起播失败时退回元素上还在响的那一首。
   *
   * 地址没解析出来时音频元素根本没被换过，上一首还在放；界面却已经切到了新歌。
   */
  function revertToLoaded(): void {
    const element = ensureAudio();
    const at = loadedKey ? queue.value.findIndex((item) => item.key === loadedKey) : -1;
    if (at >= 0) {
      index.value = at;
      currentTime.value = element.currentTime;
      duration.value = Number.isFinite(element.duration) ? element.duration : 0;
      playing.value = !element.paused;
      return;
    }
    // 旧歌已经不在队列里（整条队列被换掉）：只能停下，别让声音和界面各说各的。
    element.pause();
    element.removeAttribute('src');
    element.load();
    playing.value = false;
    currentTime.value = 0;
    duration.value = 0;
  }

  /** 真正发起播放：解析地址 → 设置 src → 播放。 */
  async function start(): Promise<void> {
    const track = current.value;
    if (!track) return;
    const source = activeSource.value;
    if (!source) {
      error.value = '该歌曲没有可用的音源';
      markFailure(track.key, 'unplayable');
      unplayableKeys.add(track.key);
      revertToLoaded();
      toast.error(error.value);
      return;
    }

    loading.value = true;
    error.value = '';
    // 起播前先摘掉上一首的「共享」标识：解析失败提前返回时，不能让界面继续显示它。
    usingShared.value = false;
    sharedBy.value = null;
    /*
     * 清掉上一次的"实际档位"：解析要等网络，这段时间它属于上一首，
     * 留着会让档位芯片与降级提示都停在上一次的结果上（明明是另一首歌）。
     */
    actualQuality.value = null;
    /*
     * 从这里到 src 设好之间，音频元素上还是上一首（解析地址要等网络）。
     * 它照旧在响、照旧发 timeupdate —— 那段时间的进度一律不算数。
     */
    resolvingSource = true;
    const token = ++loadToken;
    // 元素是否已被换成本次这首：换过之后失败就是「新歌放不了」，不能退回上一首。
    let srcSwapped = false;
    try {
      /*
       * 一起听会员共享：房间里可能已经有对方解析好的直链。
       *
       * 有就优先用它——否则没会员的一方永远只能听到试听，共享面板就成了摆设。
       * 但仍然解析一次**自己的**地址：直连被 CDN 拒绝时，那是唯一的回落路径。
       * 自己解析失败而手上有共享地址时不算错，本来就是为了借别人的。
       */
      const shared = sharedSourceProvider?.(source.platform, track.key) ?? null;
      // 带上 track.vip：网关据此判断「这首要不要借别人的会员」（非 VIP 一律用自己的账号）。
      const own = await musicApi.resolvePlay(
        source.platform,
        source.id,
        quality.value,
        track.vip,
        vipShareModeOf(source.platform),
      ).catch(
        (cause: unknown) => {
          if (shared) return null;
          throw cause;
        },
      );
      // 这次解析已被更晚的一次切歌取代：交给它落地，别再动音频元素。
      if (token !== loadToken) return;
      const result: PlayResolveResult = shared
        ? {
            url: shared.url,
            quality: quality.value,
            actualQuality: shared.quality,
            trial: shared.trial === true,
            direct: { url: shared.url, headers: shared.headers ?? {} },
          }
        : (own as PlayResolveResult);
      // 上游没给地址（版权/会员限制之外的情况）：当作确定性播不了，让越权判定跳过这首歌。
      if (!result.url) {
        error.value = '该歌曲没有可用的播放地址';
        markFailure(track.key, 'unplayable');
        unplayableKeys.add(track.key);
        revertToLoaded();
        toast.error(error.value);
        return;
      }
      const element = ensureAudio();

      /*
       * 取流方式由设置里按平台决定：
       *   proxy  直接用网关地址，完全不碰 CDN；
       *   direct 只用直连地址（上游没给直连地址时只能退回网关，否则就真没源可播了）；
       *   auto   直连优先，被防盗链拒绝后由 error 事件回退到网关并记住该平台。
       * 平台 CDN 会校验来源，浏览器改不了请求头，所以直连本来就有失败的可能。
       */
      const mode = routeModeOf(source.platform);
      const useDirect =
        mode === 'direct'
          ? Boolean(result.direct)
          : mode === 'proxy'
            ? false
            : Boolean(result.direct) && !proxyOnly.value.includes(source.platform);
      usingDirect.value = useDirect;
      // 这一首用的到底是不是对方会员：界面常驻标识、以及「为什么会跳过」的解释都靠它。
      usingShared.value = Boolean(shared);
      // 账号级共享是网关判断的：它借了谁的凭据，resolve 的响应里就带谁。
      sharedBy.value = shared ? null : (result.sharedBy ?? null);
      /*
       * 只有智能模式才准备回退。直连模式下用户要的就是「不通就失败」，
       * 偷偷回退到中转等于把他的设置改了。
       */
      /*
       * 共享地址被拒时回落到**自己的**解析结果，而不是共享地址本身——
       * 后者就是刚刚失败的那条，等于没有回落。自己也没解析出来时只能原样暴露错误。
       */
      directFallback =
        mode === 'auto' ? { proxy: own?.url ?? result.url, platform: source.platform } : null;

      element.src = useDirect && result.direct ? result.direct.url : result.url;
      srcSwapped = true;

      loadedKey = track.key;
      element.volume = volume.value;
      element.muted = muted.value;
      trial.value = result.trial;
      // 只能拿到试听片段：一起听要求两端听同一首，「一方只能听 30 秒」判定为播不了。
      if (result.trial) markFailure(track.key, 'unplayable');
      /*
       * 记下实际拿到的档位：与用户选的不一致就说明平台降级了（这首歌没这档，或账号没权限）。
       * 用户主动换档引起的那一次，还要当场说清楚原因，别让他以为"选了无损就在听无损"。
       */
      actualQuality.value = result.actualQuality ?? quality.value;
      if (announceQualityGap) {
        announceQualityGap = false;
        if (actualQuality.value !== quality.value && qualityNotice.value) toast.info(qualityNotice.value);
      }

      /*
       * 起播位置只认 pendingSeek（由调用方表达）：切歌一律 0，
       * 恢复现场 / 换音质 / 换音源才带值。在这里消费掉，免得残留到下一首。
       *
       * 设置 src 之后立刻写 currentTime 是允许的：此时 readyState 还是 HAVE_NOTHING，
       * 浏览器会把它记成「默认起播位置」，等数据到位后再跳过去。
       */
      const offset = pendingSeek;
      pendingSeek = 0;
      if (offset > 0.5) element.currentTime = offset;
      currentTime.value = offset;
      // src 已就位，往后这个元素报的就是当前曲目了。
      resolvingSource = false;

      // 歌词与播放并行加载：即使浏览器策略或音频设备导致 play() 失败，
      // 用户依然可以打开歌词页查看歌词。
      void loadLyric(track, source);

      // 同上，补全歌手/专辑的跳转信息也不阻塞播放。
      void enrichMetadata(track, index.value);

      await element.play();
      playing.value = true;
      // 这次起来了：先前记下的「播不了」作废（换音源、换档位后再试就该正常）。
      unplayableKeys.delete(track.key);
      if (result.trial) {
        toast.info('该曲目仅能获取试听片段（受版权或会员限制），可尝试在播放条切换音源');
      }
      updateMediaSession(track);
      void useLibraryStore().recordPlay(track);
    } catch (caught) {
      /*
       * 自动播放被拦不是失败：不记 error、不弹英文原文、也**不标记「播不了」**
       * （标记了会让「一起听」把这首当成该全员跳过的歌）。等用户碰一下页面再续上。
       */
      if (isAutoplayBlocked(caught)) {
        noteAutoplayBlocked();
        return;
      }
      const message = caught instanceof Error ? caught.message : '播放失败';
      const kind = classifyResolveError(caught);
      error.value = message;
      markFailure(track.key, kind);
      if (kind === 'unplayable') unplayableKeys.add(track.key);
      // 元素还没换成新歌：上一首仍在响，界面得跟着退回去。
      if (srcSwapped) playing.value = false;
      else revertToLoaded();
      toast.error(message);
    } finally {
      // 已被更晚的一次加载接手时，这两个状态归它管。
      if (token === loadToken) {
        loading.value = false;
        // 解析失败也要放行：否则 timeupdate 会被一直挡掉，界面进度从此不动。
        resolvingSource = false;
      }
    }
  }

  /** 播放指定歌曲；传入列表时同时替换整个播放队列。 */
  async function playTrack(track: UnifiedTrack, list?: UnifiedTrack[]): Promise<void> {
    // 单独点一首 / 换一张列表都是明确的新意图，电台流到此结束。
    stopRadio();
    if (list && list.length > 0) {
      queue.value = [...list];
      index.value = Math.max(
        0,
        queue.value.findIndex((item) => item.key === track.key),
      );
    } else if (!queue.value.some((item) => item.key === track.key)) {
      queue.value = [track];
      index.value = 0;
    } else {
      index.value = queue.value.findIndex((item) => item.key === track.key);
    }
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  async function playQueue(list: UnifiedTrack[], startIndex = 0): Promise<void> {
    if (list.length === 0) return;
    // 用户明确换了队列，电台流到此为止；否则会一直往别人的歌单后面追加电台歌。
    stopRadio();
    queue.value = [...list];
    index.value = Math.min(Math.max(0, startIndex), list.length - 1);
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
  }

  /* ------------------------------ 电台续播 ------------------------------ */

  function stopRadio(): void {
    const wasActive = radio.value !== null;
    radio.value = null;
    radioRetryAt = 0;
    radioTailStopped = false;
    // 房间接管时暂存的那份也要丢掉，否则退房后 syncRadioPause 会把刚退出的电台又放回来。
    pausedRadio = null;
    // 只清内存不够：存档里的电台现场还在，刷新就会被「恢复上次现场」原样读回来。
    if (wasActive) clearPersistedRadio();
  }

  /** 向网关要一批：`reset` 表示新开一个电台，否则带上会话号与当前队列的 key 去重。 */
  async function fetchRadio(
    options: { reset?: boolean; exclude?: string[] } = {},
  ): Promise<UnifiedTrack[]> {
    const state = radio.value;
    if (!state || state.loading) return [];
    // 硬底线：设置里关掉的平台不再发任何电台请求（刷新恢复的电台也走这里）。
    if (stopRadioIfBlocked()) return [];
    radio.value = { ...state, loading: true };
    try {
      const batch = await musicApi.radio(
        state.platform,
        options.reset ? undefined : state.session || undefined,
        6,
        options.exclude ?? [],
      );
      // 请求期间用户可能换了平台或停掉了电台：只在这个电台还活着时写回状态。
      if (radio.value && radio.value.platform === state.platform) {
        radio.value = {
          platform: batch.platform,
          session: batch.session,
          loading: false,
          /*
           * 网关的 hasMore 只说明「这一批有没有拿到新歌」，不是电台流的开关：
           * 上游把听过的歌又推一遍很常见，采信它会让一次抖动永久停播。
           * 电台流只由 stopRadio()（用户换歌单）结束，空批次交给冷却重试。
           */
          hasMore: true,
        };
      }
      return batch.items;
    } catch (error) {
      radioRetryAt = Date.now();
      if (radio.value && radio.value.platform === state.platform) {
        radio.value = { ...state, loading: false };
      }
      // 续播失败不弹 toast（timeupdate 每 250ms 一拍会刷屏），留日志、冷却后自动重试；
      // 首次接入失败则要说清楚为什么没歌。
      if (options.reset) {
        toast.error(error instanceof Error ? error.message : '电台接入失败');
      } else {
        console.warn('[sakura] 电台续播失败，稍后重试', error);
        // 静默 console.warn 用户根本看不出来，给一次明确提示（60 秒内最多一次）。
        if (Date.now() - radioErrorAt > 60_000) {
          radioErrorAt = Date.now();
          const reason = error instanceof Error ? error.message : '未知错误';
          toast.error(`电台续播失败：${reason}；请确认网关与两个上游已重启，或点「下一首」重试`);
        }
      }
      return [];
    }
  }

  /**
   * 开始听一个平台的电台。
   *
   * `initialTracks` 是首页卡片背后那一整批（网易云私人 FM 3 首、QQ 猜你喜欢 5 首）：
   * 发现页已经把它们取回来了，卡片只是把第一首画成封面。直接整批入队、按顺序放完，
   * **点开时一次电台请求都不打**；等最后一首开始播了，再由 maybeRefill 去要下一批。
   * 续播时 `exclude` 会带上整个队列的 key，网关据此新建会话并避开这些歌。
   *
   * 卡片没拿到板块时（例如还没绑定账号）才退化为「现取一批」。
   */
  async function startRadio(
    platform: Platform,
    initialTracks: UnifiedTrack[] = [],
  ): Promise<UnifiedTrack[]> {
    if (radioPlatformAllowed && !radioPlatformAllowed(platform)) return [];
    stopRadio();
    radio.value = { platform, session: '', loading: false, hasMore: true };

    let list = [...initialTracks];
    if (list.length === 0) {
      list = await fetchRadio({ reset: true });
      if (list.length === 0) {
        stopRadio();
        return [];
      }
    }
    // 刻意不经过 playQueue：那会清掉刚建立的电台状态（只有用户主动换歌单才该清）。
    queue.value = [...list];
    index.value = 0;
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
    toast.success('私人电台已开始，快听完时会自动续歌');
    return list;
  }

  async function doRefill(force: boolean): Promise<number> {
    const state = radio.value;
    if (!state || roomControlsPlayback()) return 0;
    if (stopRadioIfBlocked()) return 0;
    if (!force && Date.now() - radioRetryAt < RADIO_RETRY_MS) return 0;
    const items = await fetchRadio({ exclude: queue.value.map((item) => item.key) });
    // 请求期间用户可能换了歌单/停掉了电台：这时绝不能把电台歌塞进新队列。
    if (!radio.value || radio.value.platform !== state.platform) return 0;

    const existing = new Set(queue.value.map((item) => item.key));
    const fresh = items.filter((item) => !existing.has(item.key));
    if (fresh.length > 0) {
      queue.value = [...queue.value, ...fresh];
      /*
       * 补成功也留一个短节流：上游偶尔只给得出 1~2 首时，下一拍 timeupdate
       * （250ms 后）否则会立刻又去要一批。真撞到队尾时 next() 用 force=true
       * 调 refillRadio，不受这个节流影响。
       */
      radioRetryAt = Date.now();
      // 之前已经播到队尾停下了：补歌到了就自动接上，不等用户再点一下。
      if (radioTailStopped) {
        radioTailStopped = false;
        void next(true);
      }
    } else {
      /*
       * 空批次（上游把听过的歌又推了一遍，或这次请求失败）**不等于电台枯竭**。
       * 以前这里直接把 hasMore 置 false，一次抖动就永久停播 —— 正是「到最后一首
       * 点下一首也没新歌」的原因。现在只留冷却：timeupdate 稍后自动重试，
       * 用户点「下一首」会 force 立即再试。
       */
      radioRetryAt = Date.now();
      console.warn('[sakura] 电台续播：这次没拿到新歌，稍后重试');
      if (Date.now() - radioErrorAt > 60_000) {
        radioErrorAt = Date.now();
        toast.error('电台这批没有新歌，稍后会自动重试；也可以点「下一首」立即再试');
      }
      /*
       * 停在队尾时 playing=false，音频事件和队列 watch 都不会再触发，
       * 光靠「稍后自动重试」根本等不来。这里显式排一次延时重试。
       */
      if (index.value >= queue.value.length - 1) {
        setTimeout(() => {
          if (radio.value) void refillRadio(true);
        }, RADIO_RETRY_MS);
      }
    }
    return fresh.length;
  }

  /** 追加一批新歌；返回实际加进去的条数。在途时复用同一个请求，不重复打上游。 */
  async function refillRadio(force = false): Promise<number> {
    if (radioInFlight) return radioInFlight;
    const pending = doRefill(force);
    radioInFlight = pending;
    try {
      return await pending;
    } finally {
      if (radioInFlight === pending) radioInFlight = null;
    }
  }

  /** 最后一首开始播了才补下一批：首页那批按顺序放完，期间不打扰上游。 */
  function maybeRefill(): void {
    syncRadioPause();
    if (stopRadioIfBlocked()) return;
    const state = radio.value;
    if (!state || state.loading || roomControlsPlayback()) return;
    if (Date.now() - radioRetryAt < RADIO_RETRY_MS) return;
    if (index.value < 0 || queue.value.length === 0) return;
    if (queue.value.length - 1 - index.value > RADIO_REFILL_AHEAD) return;
    radioRetryAt = Date.now(); // 立刻占位，下一拍不会重复发
    // 留一条明确的日志：配合 Network 里的 /api/radio/:platform 一眼能看出续播有没有触发。
    console.info(`[sakura] 电台续播触发：${state.platform}，队列剩 ${queue.value.length - 1 - index.value} 首`);
    void refillRadio(true);
  }

  /** 往后挪一首；队尾且不循环时返回 false。 */
  function advance(auto: boolean): boolean {
    // 电台是「一路往前」的流：随机跳回听过的歌、或列表循环绕回开头都不合语义。
    const endlessRadio = Boolean(radio.value);
    if (!endlessRadio && shuffle.value && queue.value.length > 1) {
      let at = index.value;
      while (at === index.value) at = Math.floor(Math.random() * queue.value.length);
      index.value = at;
    } else if (index.value < queue.value.length - 1) {
      index.value += 1;
    } else if (endlessRadio) {
      // 队尾该由续播补上新歌，不回卷；next() 会在这里先等一次补歌。
      return false;
    } else if (repeat.value === 'all' || !auto) {
      index.value = 0;
    } else {
      return false;
    }
    return true;
  }

  /**
   * 切到下一首。
   *
   * 这次起播确定性失败（没音源 / 版权限制）就继续往后试，最多绕队列一圈：
   * 起播失败会退回上一首，如果不跳过，点「下一首」只会原地打转。
   */
  async function next(auto = false): Promise<void> {
    if (queue.value.length === 0) return;
    for (let guard = 0; guard < queue.value.length; guard += 1) {
      if (!advance(auto)) {
        /*
         * 电台撞到队尾：通常是提前续播还没回来（网络慢、或用户连点下一首）。
         * 只要还在电台模式就再要一批 —— 不因之前某次失败/空批次而放弃。
         * refillRadio 会复用在途请求，所以这里能等到那批补歌的结果。
         */
        if (radio.value) {
          const added = await refillRadio(true);
          if (added > 0 && index.value < queue.value.length - 1) {
            index.value += 1;
            pendingSeek = 0;
            currentTime.value = 0;
            await start();
            return;
          }
          // 续播还在路上（或刚失败进入冷却）：记住这个位置，补歌回来自动接着播。
          radioTailStopped = true;
        }
        playing.value = false;
        return;
      }
      const key = queue.value[index.value]?.key;
      if (key && unplayableKeys.has(key)) continue;
      pendingSeek = 0;
      currentTime.value = 0;
      await start();
      if (!failedUnplayable(key)) return;
    }
  }

  /**
   * 切到上一首。
   *
   * 点「上一首」就是**真的切上一首**：没有「播过几秒先回本曲开头」那一步，
   * 想重听本曲用进度条拖回开头。队首再往前绕到队尾，与 `next()` 的队尾回卷对称；
   * 沿用的 `guard` 循环和 `next()` 一样是为了跳过确定放不出来的歌，不原地打转。
   */
  async function prev(): Promise<void> {
    if (queue.value.length === 0) return;
    for (let guard = 0; guard < queue.value.length; guard += 1) {
      index.value = index.value > 0 ? index.value - 1 : queue.value.length - 1;
      const key = queue.value[index.value]?.key;
      if (key && unplayableKeys.has(key)) continue;
      pendingSeek = 0;
      currentTime.value = 0;
      await start();
      if (!failedUnplayable(key)) return;
    }
  }

  /**
   * 开始 / 继续播放。
   *
   * 远程控制指令走这两个方法而不是 `toggle()`：指令说的是「播放」，
   * 而不是「把状态取反」——万一两端状态稍有错位，取反会做出相反的事。
   */
  function play(): void {
    const element = ensureAudio();
    if (!element.src) {
      void start();
      return;
    }
    /*
     * 必须接住 rejection：没有用户交互时 play() 会被拒（NotAllowedError）。
     * 不接的话既是未处理的 Promise 异常，也会在控制台里刷屏——「一起听」的镜像节拍
     * 每 200ms 就会重试一次，直到用户碰了页面。
     */
    if (element.paused) void element.play().catch(handlePlayRejection);
  }

  function pause(): void {
    const element = ensureAudio();
    // 明确暂停就撤掉「待自动续播」的意图，免得用户点一下页面它又自己响起来。
    dropAutoplayIntent();
    // 用户主动暂停 = 不想听：队尾等续播的那次自动接上也一并撤掉。
    radioTailStopped = false;
    if (!element.paused) element.pause();
  }

  function toggle(): void {
    const element = ensureAudio();
    if (!element.src) {
      void start();
      return;
    }
    if (element.paused) void element.play().catch(handlePlayRejection);
    else element.pause();
  }

  function seek(seconds: number): void {
    const element = ensureAudio();
    if (!Number.isFinite(element.duration)) return;
    element.currentTime = Math.min(Math.max(0, seconds), element.duration);
    currentTime.value = element.currentTime;
  }

  function seekByRatio(ratio: number): void {
    seek(ratio * duration.value);
  }

  function setVolume(value: number): void {
    volume.value = Math.min(1, Math.max(0, value));
    ensureAudio().volume = volume.value;
    muted.value = false;
    ensureAudio().muted = false;
    persist();
  }

  function toggleMute(): void {
    muted.value = !muted.value;
    ensureAudio().muted = muted.value;
  }

  /**
   * 微调播放速率，专供「跟随同步」用。
   *
   * 偏差不大时用 1±0.05 的速率差慢慢追：听感上几乎察觉不到，也不必 seek ——
   * 而 seek 要重新缓冲，会明显卡一下。偏差偏大时调用方会直接 seek 并调回 1。
   */
  function setPlaybackRate(rate: number): void {
    const element = ensureAudio();
    if (element.playbackRate === rate) return;
    element.playbackRate = rate;
  }

  function setQuality(next: Quality): void {
    quality.value = next;
    persist();
    /* 用户主动换档：这一次若被降级，要明确告诉他为什么（自动切歌不弹，免得每首都弹一遍）。 */
    announceQualityGap = true;
    /*
     * 换档位要重新取地址、重设 src，进度得自己留着：交给 pendingSeek 起播。
     * 原先的「播起来之后再 seek 回去」不稳 —— 那时 duration 常常还是 NaN，
     * seek() 会直接返回，于是进度悄悄回到开头。
     */
    pendingSeek = currentTime.value;
    void start();
  }

  /** 播放模式的统一视图：由底层的 repeat + shuffle 两个状态推导而来。 */
  const playMode = computed<PlayMode>(() => {
    if (shuffle.value) return 'shuffle';
    if (repeat.value === 'off') return 'order';
    if (repeat.value === 'one') return 'one';
    return 'all';
  });

  function setPlayMode(mode: PlayMode): void {
    if (mode === 'shuffle') {
      shuffle.value = true;
      // 随机播放需要能一直随机下去，切进来时让开单曲循环。
      if (repeat.value === 'one') repeat.value = 'all';
    } else {
      shuffle.value = false;
      repeat.value = mode === 'order' ? 'off' : mode === 'one' ? 'one' : 'all';
    }
    persist();
  }

  /** 仅记录音源偏好，不触发立即播放。 */
  function setPreferredPlatform(platform: Platform | null): void {
    preferredPlatform.value = platform;
    persist();
  }

  /** 手动切换音源：切到另一个平台并保持播放进度。 */
  async function switchPlatform(platform: Platform): Promise<void> {
    const track = current.value;
    if (!track) return;
    if (!track.sources.some((source) => source.platform === platform)) {
      toast.info('这首歌在另一平台没有找到对应资源');
      return;
    }
    // 换音源同样要保持进度：起播位置走 pendingSeek（同 setQuality）。
    pendingSeek = currentTime.value;
    preferredPlatform.value = platform;
    persist();
    await start();
  }

  function toggleExpanded(): void {
    expanded.value = !expanded.value;
  }

  function addToQueue(track: UnifiedTrack): void {
    if (queue.value.some((item) => item.key === track.key)) {
      toast.info('播放队列中已有这首歌');
      return;
    }
    queue.value = [...queue.value, track];
    toast.success('已加入播放队列');
  }

  function removeFromQueue(trackKey: string): void {
    const position = queue.value.findIndex((item) => item.key === trackKey);
    if (position < 0) return;
    queue.value = queue.value.filter((item) => item.key !== trackKey);
    if (position < index.value) index.value -= 1;
    else if (position === index.value) index.value = Math.min(index.value, queue.value.length - 1);
  }

  /** 按队列下标移除（同一首歌可能在队列里出现多次，用下标才精确）。 */
  function removeFromQueueAt(position: number): void {
    if (position < 0 || position >= queue.value.length) return;
    const removingCurrent = position === index.value;
    queue.value = queue.value.filter((_, itemIndex) => itemIndex !== position);

    if (position < index.value) {
      index.value -= 1;
      return;
    }
    if (removingCurrent) {
      // 移除正在播放的这首：队列没空就接着播下一首，空了就停下来。
      if (queue.value.length === 0) {
        index.value = -1;
        void stop();
      } else {
        // 顶上来的是一首新歌：进度得从 0 起，别把被移除那首的位置带过去。
        index.value = Math.min(position, queue.value.length - 1);
        pendingSeek = 0;
        currentTime.value = 0;
        duration.value = 0;
        void start();
      }
    }
  }

  /** 播放队列里的第 N 首。 */
  async function playAt(position: number): Promise<void> {
    if (position < 0 || position >= queue.value.length) return;
    index.value = position;
    pendingSeek = 0;
    currentTime.value = 0;
    duration.value = 0;
    await start();
    // 用户直接跳到队尾附近时，别等下一拍 timeupdate 才想起来续播。
    maybeRefill();
  }

  function stop(): void {
    const element = ensureAudio();
    // 清空现场：下次起播从头开始，别继承上一首的进度。
    pendingSeek = 0;
    // 作废可能还在路上的那次加载，否则它回来时会把刚停掉的东西又播上。
    loadToken += 1;
    element.pause();
    element.removeAttribute('src');
    // 只重置媒体元素状态，不触发 error 事件处理（error 监听里已对空 src 做了短路）。
    element.load();
    loadedKey = null;
    playing.value = false;
    loading.value = false;
    // 现场都清空了，没什么可续播的。
    dropAutoplayIntent();
  }

  function clearQueue(): void {
    stopRadio();
    queue.value = [];
    index.value = -1;
    currentTime.value = 0;
    duration.value = 0;
    lyric.value = { lrc: '', trans: '', roma: '' };
    trial.value = false;
    actualQuality.value = null;
    stop();
  }

  // 起播前就登记好：媒体控件的按钮是按登记时的动作表生成的。
  setupMediaSession();

  return {
    queue,
    index,
    playing,
    /** 真正出声的次数（缓冲结束 / 从卡顿恢复都会 +1），多设备上报用它补报准确位置。 */
    playbackStarts,
    loading,
    error,
    /** 最近一次播放失败的分类信号：'一起听'据此决定是否全员跳过。 */
    lastFailure,
    /** 暂停/恢复落盘：房间期间用它保护用户的个人播放现场。 */
    setPersistencePaused,
    /** 接管「一曲播完」：'一起听'用它把换歌交给服务端。 */
    setEndHandler,
    currentTime,
    /** 逐字歌词用的高精度播放时间（秒）。 */
    preciseTime,
    duration,
    volume,
    muted,
    quality,
    repeat,
    shuffle,
    playMode,
    preferredPlatform,
    /** 直连被拒的平台（此后一律走网关中转）。 */
    proxyOnly,
    /** 各平台的取流方式（智能 / 直连 / 中转）。 */
    routeMode,
    routeModeOf,
    setRouteMode,
    /** 各平台播放 VIP 歌曲时用谁的会员（auto / shared / own）。 */
    vipShareModeOf,
    setVipShareMode,
    /** 当前这首走的是不是直连（false = 字节经网关转发）。 */
    usingDirect,
    /** 当前这首用的是不是一起听里对方提供的会员地址。 */
    usingShared,
    /** 账号级会员共享：这首用的是谁分享的会员（null = 自己的凭据）。 */
    sharedBy,
    /**
     * 注入一起听会员共享的地址来源。
     *
     * 房间那边持有 `room-source` 事件带来的直链；播放器每次起播时问一次，
     * 拿不到就按原来的路子自己解析。
     */
    setSharedSourceProvider,
    lyric,
    lyricLoading,
    expanded,
    trial,
    /** 实际拿到的档位（可能与 `quality` 不同 = 被降级）。 */
    actualQuality,
    /** 降级原因（空串 = 没有降级），界面照它解释给用户。 */
    qualityNotice,
    current,
    activeSource,
    progress,
    hasNext,
    /** 当前电台（null = 普通队列）；队列面板可据此显示「自动续播中」。 */
    radio,
    setRadioPlatformGuard,
    playTrack,
    playQueue,
    startRadio,
    stopRadio,
    refillRadio,
    next,
    prev,
    toggle,
    play,
    pause,
    seek,
    seekByRatio,
    setVolume,
    toggleMute,
    setPlaybackRate,
    setQuality,
    setPlayMode,
    setPreferredPlatform,
    resetProxyOnly,
    switchPlatform,
    toggleExpanded,
    addToQueue,
    removeFromQueue,
    removeFromQueueAt,
    playAt,
    clearQueue,
  };
});
