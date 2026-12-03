export type Platform = 'netease' | 'qq';

export interface ArtistRef {
  name: string;
  /** 平台内歌手 ID，用于跳转歌手页。 */
  id?: string;
  /** `id` 所属平台，缺省表示来源未知（此时不渲染跳转）。 */
  platform?: Platform;
}

export interface TrackSource {
  platform: Platform;
  id: string;
  mid?: string;
  numericId?: string;
}

/** 按行 LRC 与逐字歌词都原样返回，由客户端按可用性自己选择。 */
export interface LyricResult {
  lrc: string;
  trans: string;
  roma: string;
  /** 网易云 YRC 逐字 lyrics 原文；上游没给时缺省。 */
  yrc?: string;
  /** QQ 音乐 QRC 逐字歌词原文；上游没给时缺省。 */
  qrc?: string;
}

export interface UnifiedTrack {
  key: string;
  title: string;
  artists: ArtistRef[];
  album: { name: string; cover?: string; id?: string; platform?: Platform };
  durationMs: number;
  sources: TrackSource[];
  vip?: boolean;
  /**
   * 这首歌**本身存在**哪些音质档位（低→高）。
   *
   * 缺省 = 不知道（本地曲目，或平台这次没给这份数据）——此时**不要**置灰任何档位，
   * 「不知道」和「没有」必须分得开。
   *
   * 它只回答"平台有没有这份文件"，不回答"你的账号能不能听"：会员/版权受限是另一回事
   * （同一首歌四档文件都在、却四档都没权限，很常见）。
   */
  qualities?: Quality[];
  /**
   * 各档的文件大小（字节），与 `qualities` 同源。
   * QQ 音乐客户端的音质面板逐档标了体积，我们照它显示。缺省 = 不知道，不是 0 字节。
   */
  qualitySizes?: Partial<Record<Quality, number>>;
  /**
   * `qualities` 是不是完整的。
   *
   * QQ 曲目一拿到就是完整的；网易云的搜索结果与歌单只带基础档，高级档要单曲详情里的
   * `privilege.maxBrLevel` 才知道，那时这里是 false —— 播放时会补一次详情（见 player store）。
   * 缺省当作"不完整"，宁可多补一次，也不要少显示几档。
   */
  qualitiesComplete?: boolean;
  /** 播放历史条目会带上播放时间。 */
  playedAt?: string;
}

export interface PlaylistSummary {
  platform: Platform;
  id: string;
  title: string;
  cover?: string;
  description?: string;
  trackCount?: number;
}

export interface SakuraUser {
  id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  role: string;
  createdAt: string;
}

export interface UserStats {
  playlists: number;
  favorites: number;
  history: number;
}

export interface AccountProfile {
  nickname: string;
  avatar?: string;
  userId?: string;
  /** 账号整体是否为会员；缺省表示上游未给出，界面不显示标识。 */
  vip?: boolean;
  /**
   * 会员档位标识（ASCII，取值是「点亮的上游字段名」）：QQ 音乐 `vip`（绿钻）/
   * `svip`（豪华绿钻）/ `huge_vip`（超级会员，字段名是历史包袱）。
   * 网易云目前一律不填（上游给不出可靠档位）。展示文案由客户端映射（见 `formatVipLabel`）。
   */
  vipLabel?: string;
  /** 凭据是哪种登录拿到的（`wx` = 微信扫码，`qq` = QQ 扫码），界面上标在昵称旁。 */
  login?: 'qq' | 'wx';
}

export interface PlatformStatus {
  platform: Platform;
  ok: boolean;
  count: number;
  error?: string;
}

/** 搜索页的类型页签。 */
export type SearchType = 'song' | 'artist' | 'album' | 'playlist';

/** 某个歌手/专辑在单个平台上的坐标，用于渲染可跳转的平台徽标。 */
export interface MediaSource {
  platform: Platform;
  id: string;
}

/** 单平台歌手条目：歌手详情页返回的模型。 */
export interface PlatformArtist {
  platform: Platform;
  /** 平台内标识：网易云为数字 ID，QQ 音乐为歌手 mid。 */
  id: string;
  name: string;
  avatar?: string;
  subtitle?: string;
  songCount?: number;
  albumCount?: number;
}

/** 单平台专辑条目：专辑详情页返回的模型。 */
export interface PlatformAlbum {
  platform: Platform;
  id: string;
  name: string;
  cover?: string;
  artists: ArtistRef[];
  releaseDate?: string;
  trackCount?: number;
}

/**
 * 跨平台合并后的歌手：同名歌手只占一张卡片，
 * `sources` 里是各平台入口，点哪个平台徽标就进哪个平台的歌手页。
 */
export interface UnifiedArtist {
  key: string;
  name: string;
  avatar?: string;
  subtitle?: string;
  songCount?: number;
  albumCount?: number;
  sources: MediaSource[];
}

/** 跨平台合并后的专辑：专辑名与首位歌手都相同才算同一张。 */
export interface UnifiedAlbum {
  key: string;
  name: string;
  cover?: string;
  artists: ArtistRef[];
  releaseDate?: string;
  trackCount?: number;
  sources: MediaSource[];
}

export interface SearchResult {
  keyword: string;
  type: SearchType;
  page: number;
  limit: number;
  /** type=song 时有效。 */
  items: UnifiedTrack[];
  /** type=artist 时有效。 */
  artists: UnifiedArtist[];
  /** type=album 时有效。 */
  albums: UnifiedAlbum[];
  /** type=playlist 时有效。 */
  playlists: PlaylistSummary[];
  platforms: PlatformStatus[];
}

export interface ArtistDetail {
  artist: PlatformArtist;
  items: UnifiedTrack[];
  /** 已包装成合并模型，可直接交给专辑卡片渲染。 */
  albums: UnifiedAlbum[];
}

export interface AlbumDetail {
  album: PlatformAlbum;
  items: UnifiedTrack[];
}

export interface ServerCredential {
  platform: Platform;
  platformLabel: string;
  mode: 'server';
  profile: AccountProfile;
  status: string;
  lastError: string | null;
  updatedAt: string;
}

/** 会员共享里的一位用户（供方或受方）。 */
export interface VipShareUser {
  userId: string;
  username: string;
  nickname: string;
  avatar: string | null;
}

/** 一条还没被领取的分享码。 */
export interface VipShareInvite {
  id: string;
  platform: Platform;
  createdAt: string;
  expiresAt: string;
}

/** 一条生效中的会员共享授权。`user` 是「对端」：借出时是受方，借入时是供方。 */
export interface VipShareGrant {
  id: string;
  platform: Platform;
  user: VipShareUser;
  createdAt: string;
}

/**
 * 播放 VIP 歌曲时的鉴权偏好（按平台分别设置）：
 *   auto   自动：自己播得了就用自己的，只有 VIP 歌曲自己播不了/只能试听时才借；
 *   shared 优先共享：VIP 歌曲优先用借来的会员，借不到才退回自己的；
 *   own    仅自己：从不借用，播不了就是播不了。
 *
 * 只影响 VIP 歌曲；普通歌曲永远用登录用户自己的账号。
 */
export type VipShareMode = 'auto' | 'shared' | 'own';

/** 我的会员共享总览。 */
export interface VipShareOverview {
  /** 我生成、还没被领取且没过期的分享码。 */
  invites: VipShareInvite[];
  /** 我借给别人的。 */
  outgoing: VipShareGrant[];
  /** 别人借给我的。 */
  incoming: VipShareGrant[];
}

/* ------------------------------ 管理后台 ------------------------------ */

/** 管理后台可以切换的账号角色。 */
export type AdminRole = 'admin' | 'user';

/** 管理后台概览统计。 */
export interface AdminOverview {
  users: {
    total: number;
    admins: number;
    disabled: number;
    newToday: number;
    activeToday: number;
  };
  sessions: { active: number };
  plays: { today: number; week: number };
  credentials: Array<{ platform: Platform; status: string; count: number }>;
  shares: { active: number; pendingInvites: number };
  togetherSeconds: number;
  platformPlays: Array<{ platform: Platform; plays: number }>;
  topTracks: Array<{
    platform: Platform;
    trackId: string;
    title: string;
    artists: string;
    plays: number;
  }>;
}

/** 管理后台用户列表 / 详情里的用户条目。 */
export interface AdminUser {
  id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  role: string;
  createdAt: string;
  disabledAt: string | null;
  plays: number;
  lastPlayedAt: string | null;
  favorites: number;
  playlists: number;
  sessions: number;
}

export interface AdminUserList {
  items: AdminUser[];
  total: number;
  page: number;
  limit: number;
}

/** 管理端看到的第三方凭据（不含任何密钥 / cookie）。 */
export interface AdminCredential {
  platform: Platform;
  status: string;
  lastError: string | null;
  lastCheckedAt: string | null;
  updatedAt: string;
}

/** 凭据列表条目：在凭据本体上补上所属用户。 */
export interface AdminCredentialItem extends AdminCredential {
  userId: string;
  username: string;
  nickname: string;
}

export interface AdminCredentialList {
  items: AdminCredentialItem[];
  total: number;
  page: number;
  limit: number;
}

/** 管理端看到的登录会话。刻意不含 token 哈希。 */
export interface AdminSession {
  id: string;
  userId: string;
  username: string;
  nickname: string;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

export interface AdminSessionList {
  items: AdminSession[];
  total: number;
  page: number;
  pageCount: number;
}

/** 管理端看到的在线设备（来自内存里的 SSE 连接快照）。 */
export interface AdminDevice {
  userId: string;
  username: string;
  nickname: string;
  deviceId: string;
  name: string;
  kind: 'web' | 'android' | 'windows' | string;
  connectedAt: string;
  playing: boolean;
  track: string | null;
  artists: string | null;
  lastReportAt: string | null;
}

export interface AdminDeviceList {
  items: AdminDevice[];
  total: number;
  page: number;
  pageCount: number;
}

/** 分享关系里的一位对端用户。 */
export interface AdminShareUser {
  userId: string;
  username: string;
  nickname: string;
  avatar: string | null;
}

/** 用户借出 / 借入的一条会员共享。 */
export interface AdminShareEdge {
  id: string;
  platform: Platform;
  createdAt: string;
  user: AdminShareUser;
}

export interface AdminRecentPlay {
  platform: Platform;
  title: string;
  artists: string;
  playedAt: string;
}

export interface AdminUserDetail {
  user: AdminUser;
  credentials: AdminCredential[];
  outgoing: AdminShareEdge[];
  incoming: AdminShareEdge[];
  recentPlays: AdminRecentPlay[];
}

/** 生效中的共享：供方 → 受方。 */
export interface AdminVipShare {
  id: string;
  platform: Platform;
  createdAt: string;
  owner: AdminShareUser;
  grantee: AdminShareUser;
}

/** 还没被领取的邀请码。 */
export interface AdminVipInvite {
  id: string;
  platform: Platform;
  createdAt: string;
  expiresAt: string;
  owner: AdminShareUser;
}

export interface AdminVipShareOverview {
  shares: AdminVipShare[];
  invites: AdminVipInvite[];
}

export type BindStatus =
  | 'waiting'
  | 'scanned'
  | 'confirmed'
  | 'success'
  | 'expired'
  | 'refused'
  | 'error';

/** QQ 音乐的三种扫码方式：手机 QQ / 微信 / QQ 音乐客户端。 */
export type QqLoginType = 'qq' | 'wx' | 'mobile';

export interface BindStartResult {
  platform: Platform;
  identifier: string;
  qrImage: string;
  loginType: 'pc' | QqLoginType;
}

export interface BindPollResult {
  platform: Platform;
  status: BindStatus;
  message?: string;
  ticket?: string;
  profile?: AccountProfile;
}

export interface BindCommitResult {
  platform: Platform;
  mode: 'server' | 'local';
  profile: AccountProfile;
  credential?: { cookie: string; raw?: Record<string, unknown> };
}

export interface Playlist {
  id: string;
  name: string;
  description: string;
  cover: string | null;
  trackCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoverSection {
  key: string;
  title: string;
  subtitle?: string;
  platform: Platform;
  kind: 'tracks' | 'playlists' | 'toplists';
  items: Array<UnifiedTrack | PlaylistSummary>;
}

export interface DiscoverFeed {
  sections: DiscoverSection[];
  errors: Array<{ platform: Platform; section: string; message: string }>;
}

/** 电台（私人 FM / 猜你喜欢）续播的一批曲目。 */
export interface RadioBatch {
  /** 续播时原样带回，服务端据此记住这个电台已经推过哪些歌。 */
  session: string;
  platform: Platform;
  items: UnifiedTrack[];
  /** 上游是否还能继续请求；空批次仍为 true，由客户端冷却后重试。 */
  hasMore: boolean;
}

export interface CollectionDetail {
  platform: Platform;
  id: string;
  title: string;
  cover?: string;
  description?: string;
  trackCount?: number;
  items: UnifiedTrack[];
}

/**
 * 「从平台导入」的结果：新建的本地歌单与统计。
 *
 * 导入是**单向复制**：本地这张与平台那张之后各走各的，不会互相同步。
 */
export interface PlatformImportResult {
  playlist: Playlist;
  /** 实际写入的曲目数。 */
  added: number;
  /** 因重复或缺少音源而跳过的数量。 */
  skipped: number;
  /** 平台侧的曲目总数。 */
  total: number;
  /** 是否因为单次上限只导入了前面一部分。 */
  truncated: boolean;
}

/**
 * 音质档位（两个平台的并集，各家只有其中几档）。
 *
 *   standard / high / lossless  两边都有：QQ 叫「标准品质 / HQ 高品质 / SQ 无损品质」，
 *                               网易云叫「标准 / 极高 / 无损」；
 *   hires                       Hi-Res，**只有网易云有**（QQ 的最高档直接是母带）；
 *   spatial / master / surround 两边都有：QQ 叫「臻品音质 / 臻品母带 4.0 / 臻品全景声」，
 *                               网易云叫「高清臻音 / 超清母带 / 沉浸环绕声」，
 *                               但都要对应等级的会员，等级不够时上游不给地址、自动降级。
 */
export type Quality =
  | 'standard'
  | 'high'
  | 'lossless'
  | 'hires'
  | 'spatial'
  | 'master'
  | 'surround';

/** 直连播放所需的地址与请求头（由平台 CDN 的防盗链要求决定）。 */
export interface DirectStream {
  url: string;
  /**
   * 直连时客户端要自己附加的请求头。
   * 注意：浏览器**无法**设置 `Referer` / `Origin`，所以 Web 端只有在平台不校验时才直连得通。
   */
  headers: Record<string, string>;
}

export interface PlayResolveResult {
  /** 网关代理地址（相对路径），字节经服务器转发。 */
  url: string;
  quality: Quality;
  /**
   * 实际拿到的档位。与 `quality` 不同就说明平台降级了 —— 界面要据此把原因说清楚，
   * 否则用户会以为"选了无损就在听无损"。
   */
  actualQuality?: Quality;
  trial: boolean;
  /** 直连地址：客户端自己向 CDN 取流，服务器不占音频带宽。 */
  direct?: DirectStream;
  /**
   * 这一次的会员权益来自**别人**的分享（账号级会员共享，不是「一起听」房间）。
   * 为空表示用的是自己的凭据。界面靠它在播放条上说明「这首是谁的会员」。
   */
  sharedBy?: { userId: string; name: string };
}

/** 平台的固定顺序：合并、展示都按它来，不要依赖对象键序。 */
export const PLATFORMS: Platform[] = ['netease', 'qq'];

export const PLATFORM_LABEL: Record<Platform, string> = {
  netease: '网易云',
  qq: 'QQ 音乐',
};

/**
 * 平台能力维度。
 *
 * 与「平台」是两回事：平台是代码里有哪些上游，能力是用户想让它参与哪些功能。
 * 播放不在其中 —— 关掉一个平台只是不再拿它做发现与检索，已经收藏的歌照常能放。
 */
export type Capability = 'search' | 'discover' | 'library';

export const CAPABILITIES: Capability[] = ['search', 'discover', 'library'];

export const CAPABILITY_LABEL: Record<Capability, string> = {
  search: '参与搜索',
  discover: '首页推荐',
  library: '账号歌单',
};

export const CAPABILITY_HINT: Record<Capability, string> = {
  search: '搜索单曲、歌手、专辑、歌单时包含这个平台',
  discover: '首页的每日推荐、FM、榜单、热门歌单包含这个平台',
  library: '「我的音乐」里展示这个平台账号的收藏与歌单',
};

/** 平台在服务端声明的静态能力；为 false 的能力不渲染开关。 */
export interface PlatformManifest {
  platform: Platform;
  label: string;
  capabilities: Record<Capability, boolean>;
}

/** 云端偏好条目（key-value，网关不解释语义）。 */
export interface PreferenceEntry {
  key: string;
  value: unknown;
  updatedAt: string;
}


export const PLATFORM_COLOR: Record<Platform, string> = {
  netease: '#e0453a',
  qq: '#31c27c',
};

/**
 * 音质档位的通用叫法（网易云客户端的口径）。
 *
 * QQ 客户端用另一套名字（标准品质 / HQ 高品质 / SQ 无损品质 / 臻品母带 4.0 …），
 * 由下面的 QQ_QUALITY_* 覆盖，见 `qualityMenuLabel` / `qualityLabel`。
 */
export const QUALITY_LABEL: Record<Quality, string> = {
  standard: '标准',
  high: '极高',
  lossless: '无损',
  hires: 'Hi-Res',
  spatial: '高清臻音',
  master: '超清母带',
  surround: '沉浸环绕声',
};

/*
 * QQ 音乐客户端的叫法，口径对齐 QQ 音乐 20.x 的音质面板。两张表成对出现：
 *   `MENU` 是音质面板里那一行的完整写法，`SHORT` 是芯片那种紧凑处的短名 ——
 *   客户端自己也是这么分的：面板写「臻品母带 4.0」，播放条那颗芯片只写「臻品母带」。
 *
 * 注意后三档在 QQ 侧是「臻品」系列，和通用叫法指的是同一个 `Quality`：
 *   spatial→臻品音质、master→臻品母带、surround→臻品全景声。
 * 旧版/国际版客户端那套英文名（Master / Spatial Audio / Surround Audio）已经不用了。
 */
const QQ_QUALITY_MENU: Partial<Record<Quality, string>> = {
  standard: '标准品质',
  high: 'HQ 高品质',
  lossless: 'SQ 无损品质',
  spatial: '臻品音质',
  master: '臻品母带 4.0',
  surround: '臻品全景声',
};

const QQ_QUALITY_SHORT: Partial<Record<Quality, string>> = {
  standard: '标准',
  high: 'HQ',
  lossless: 'SQ',
  spatial: '臻品音质',
  master: '臻品母带',
  surround: '臻品全景声',
};

/** 需要"对应等级会员"的高级档。降级提示与面板底部说明都要区别对待它们。 */
export const PREMIUM_QUALITIES: Quality[] = ['hires', 'spatial', 'master', 'surround'];

/** 音质面板里用的完整档位名（不给平台就用通用叫法）。 */
export function qualityMenuLabel(quality: Quality, platform?: Platform): string {
  if (platform === 'qq') return QQ_QUALITY_MENU[quality] ?? QUALITY_LABEL[quality];
  return QUALITY_LABEL[quality];
}

/**
 * 紧凑处用的档位名：播放条那颗芯片、以及「这首歌没有「…」」这类提示语。
 * 芯片必须用短名，否则会被「臻品母带 4.0」「SQ 无损品质」这种完整名撑开。
 */
export function qualityLabel(quality: Quality, platform?: Platform): string {
  if (platform === 'qq') return QQ_QUALITY_SHORT[quality] ?? QUALITY_LABEL[quality];
  return QUALITY_LABEL[quality];
}

/* ------------------------------ 扫码登录 ------------------------------ */

export type QrLoginStatus =
  | 'pending'
  | 'scanned'
  | 'confirmed'
  | 'consumed'
  | 'expired'
  | 'cancelled';

export interface QrDeviceInfo {
  /** 服务端归纳好的展示名，例如「Chrome · Windows」。 */
  name: string;
  userAgent: string;
  ip: string;
  createdAt: string;
}

export interface QrCreateResult {
  token: string;
  /** 二维码内容，手机端按 `sakura-music://qr-login` 解析。 */
  payload: string;
  expiresAt: string;
}

export interface QrLoginState {
  status: QrLoginStatus;
  expiresAt: string;
  device: QrDeviceInfo;
  /** 已被手机扫码时，创建方能看到是谁扫的。 */
  user: { username: string; nickname: string; avatar: string | null } | null;
}
