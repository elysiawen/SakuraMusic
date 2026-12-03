import { apiRequest } from './client';
import type {
  AdminCredentialList,
  AdminOverview,
  AdminDeviceList,
  AdminRole,
  AdminSessionList,
  AdminUserDetail,
  AdminUserList,
  AdminVipShareOverview,
  AlbumDetail,
  ArtistDetail,
  BindCommitResult,
  BindPollResult,
  BindStartResult,
  CollectionDetail,
  DiscoverFeed,
  LyricResult,
  Playlist,
  PlaylistSummary,
  PlayResolveResult,
  Platform,
  PlatformImportResult,
  QqLoginType,
  Quality,
  RadioBatch,
  SakuraUser,
  PlatformManifest,
  PreferenceEntry,
  QrCreateResult,
  QrLoginState,
  SearchResult,
  SearchType,
  ServerCredential,
  UnifiedTrack,
  UserStats,
  VipShareGrant,
  VipShareInvite,
  VipShareMode,
  VipShareOverview,
} from './types';

/* ------------------------------ 账户 ------------------------------ */

export const authApi = {
  me: () => apiRequest<{ user: SakuraUser | null; stats: UserStats | null }>('/api/auth/me'),
  login: (username: string, password: string) =>
    apiRequest<{ user: SakuraUser }>('/api/auth/login', { method: 'POST', body: { username, password } }),
  register: (username: string, password: string, nickname?: string) =>
    apiRequest<{ user: SakuraUser }>('/api/auth/register', {
      method: 'POST',
      body: { username, password, nickname },
    }),
  logout: () => apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  updateProfile: (input: { nickname?: string; avatar?: string | null }) =>
    apiRequest<{ user: SakuraUser }>('/api/auth/profile', { method: 'PATCH', body: input }),
  changePassword: (oldPassword: string, newPassword: string) =>
    apiRequest<{ ok: boolean }>('/api/auth/password', { method: 'POST', body: { oldPassword, newPassword } }),
  /** 删除账户及全部数据，不可恢复；需携带密码验证。 */
  deleteAccount: (password: string) =>
    apiRequest<{ ok: boolean }>('/api/auth/account', { method: 'DELETE', body: { password } }),

  /* 扫码登录：网页端创建二维码并轮询，手机端负责扫码确认。 */
  qrCreate: () => apiRequest<QrCreateResult>('/api/auth/qr', { method: 'POST' }),
  qrStatus: (token: string) =>
    apiRequest<QrLoginState>(`/api/auth/qr/${encodeURIComponent(token)}`),
  /** 二维码被手机确认后，用同一个 token 换会话（服务端只允许消费一次）。 */
  qrLogin: (token: string) =>
    apiRequest<{ user: SakuraUser }>(`/api/auth/qr/${encodeURIComponent(token)}/login`, {
      method: 'POST',
    }),
  qrCancel: (token: string) =>
    apiRequest<{ ok: boolean }>(`/api/auth/qr/${encodeURIComponent(token)}`, { method: 'DELETE' }),
};

/* ------------------------------ 凭据 ------------------------------ */

export const credentialApi = {
  listServer: () => apiRequest<{ items: ServerCredential[] }>('/api/credentials'),
  startBind: (platform: Platform, loginType?: QqLoginType) =>
    apiRequest<BindStartResult>('/api/bind/start', { method: 'POST', body: { platform, loginType } }),
  /** 释放扫码会话（手机端扫码用于及时断开 MQTT 连接）。 */
  releaseBind: (loginType: string, identifier: string) =>
    apiRequest<{ ok: boolean }>('/api/bind/session', { method: 'DELETE', query: { loginType, identifier } }),
  pollBind: (platform: Platform, identifier: string, loginType?: string) =>
    apiRequest<BindPollResult>('/api/bind/poll', { query: { platform, identifier, loginType } }),
  commitBind: (ticket: string, mode: 'server' | 'local') =>
    apiRequest<BindCommitResult>('/api/bind/commit', { method: 'POST', body: { ticket, mode } }),
  unbind: (platform: Platform) =>
    apiRequest<{ ok: boolean }>(`/api/credentials/${platform}`, { method: 'DELETE' }),
  refresh: (platform: Platform) =>
    apiRequest<{
      mode: 'server' | 'local';
      valid: boolean;
      profile?: { nickname: string; avatar?: string };
      credential?: { cookie: string; raw?: Record<string, unknown> };
      message?: string;
    }>(`/api/credentials/${platform}/refresh`, { method: 'POST' }),
  status: (platform: Platform) =>
    apiRequest<{ bound: boolean; valid: boolean; profile?: { nickname: string; avatar?: string } }>(
      `/api/credentials/${platform}/status`,
    ),
};

/* ---------------------------- 会员共享 ---------------------------- */

/**
 * 账号级会员共享（与「一起听」房间内的共享无关）。
 *
 * 供方生成一次性分享码，受方领取后长期有效，直到任一方停用。
 * 只有凭据**存在服务器上**的平台才能分享 —— 网关必须能自己拿到供方的 cookie 才能代取流。
 */
export const vipShareApi = {
  list: () => apiRequest<VipShareOverview>('/api/vip-shares'),
  createInvite: (platform: Platform) =>
    apiRequest<{ invite: VipShareInvite; code: string }>('/api/vip-shares/invites', {
      method: 'POST',
      body: { platform },
    }),
  cancelInvite: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/vip-shares/invites/${id}`, { method: 'DELETE' }),
  claim: (code: string) =>
    apiRequest<{ share: VipShareGrant }>('/api/vip-shares/claim', {
      method: 'POST',
      body: { code },
    }),
  revoke: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/vip-shares/${id}`, { method: 'DELETE' }),
};

/* ------------------------------ 管理后台 ------------------------------ */

/**
 * 管理员专用接口（`users.role === 'admin'`）。
 *
 * 只读写管理维度：账号角色 / 禁用、强制重置密码、全站凭据健康度与共享关系。
 * 所有响应都不含密钥与 cookie —— 管理端只负责「看状态、做处置」，拿不到任何凭据原文。
 */
export const adminApi = {
  overview: () => apiRequest<AdminOverview>('/api/admin/overview'),
  users: (params: { query?: string; role?: string; status?: string; page?: number; limit?: number }) =>
    apiRequest<AdminUserList>('/api/admin/users', { query: params }),
  userDetail: (id: string) =>
    apiRequest<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}`),
  updateUser: (id: string, input: { nickname?: string; role?: AdminRole; disabled?: boolean }) =>
    apiRequest<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    }),
  resetPassword: (id: string, password: string) =>
    apiRequest<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}/password`, {
      method: 'POST',
      body: { password },
    }),
  deleteUser: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  sessions: (params: { query?: string; status?: string; page?: number; limit?: number }) =>
    apiRequest<AdminSessionList>('/api/admin/sessions', { query: params }),
  revokeSession: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/admin/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  devices: (params: { query?: string; kind?: string; page?: number; limit?: number }) =>
    apiRequest<AdminDeviceList>('/api/admin/devices', { query: params }),
  kickDevice: (userId: string, deviceId: string) =>
    apiRequest<{ ok: boolean }>('/api/admin/devices/kick', {
      method: 'POST',
      body: { userId, deviceId },
    }),
  credentials: (params: { platform?: string; status?: string; page?: number; limit?: number }) =>
    apiRequest<AdminCredentialList>('/api/admin/credentials', { query: params }),
  vipShares: () => apiRequest<AdminVipShareOverview>('/api/admin/vip-shares'),
  revokeShare: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/admin/vip-shares/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  cancelInvite: (id: string) =>
    apiRequest<{ ok: boolean }>(`/api/admin/vip-share-invites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};

/* ------------------------------ 音乐 ------------------------------ */

export const musicApi = {
  /** 平台清单与静态能力：设置页据此渲染开关，客户端不再写死平台名。 */
  platforms: () => apiRequest<{ items: PlatformManifest[] }>('/api/platforms'),
  search: (keyword: string, type: SearchType = 'song', page = 1, limit = 20, platforms?: string) =>
    apiRequest<SearchResult>('/api/search', { query: { keyword, type, page, limit, platforms } }),
  artist: (platform: Platform, id: string) =>
    apiRequest<ArtistDetail>(`/api/artist/${platform}/${encodeURIComponent(id)}`),
  album: (platform: Platform, id: string) =>
    apiRequest<AlbumDetail>(`/api/album/${platform}/${encodeURIComponent(id)}`),
  track: (platform: Platform, id: string) =>
    apiRequest<{ track: UnifiedTrack }>(`/api/track/${platform}/${encodeURIComponent(id)}`),
  lyric: (platform: Platform, id: string) =>
    apiRequest<LyricResult>(`/api/track/${platform}/${encodeURIComponent(id)}/lyric`),
  /**
   * `vip` 是「这首歌要不要会员」：网关只在它为 true（或未知但补查后为 true）时，
   * 才会借用别人分享的会员。非 VIP 歌曲一律用登录用户自己的凭据。
   */
  resolvePlay: (
    platform: Platform,
    id: string,
    quality: Quality,
    vip?: boolean,
    shareMode?: VipShareMode,
  ) =>
    apiRequest<PlayResolveResult>('/api/play/resolve', {
      method: 'POST',
      body: { platform, id, quality, vip, shareMode },
    }),
  discoverFeed: (platforms?: string) =>
    apiRequest<DiscoverFeed>('/api/discover/feed', { query: { platforms } }),
  /**
   * 电台续播：`session` 为空表示新开一个电台，`exclude` 是当前队列的 track.key。
   * 上游一次给 3~5 首，网关只做去重、不再攒批，所以这里就是一小批，
   * 快听完时再要下一批。
   */
  radio: (platform: Platform, session?: string, limit = 6, exclude: string[] = []) =>
    apiRequest<RadioBatch>(`/api/radio/${platform}`, {
      query: {
        session,
        limit,
        exclude: exclude.slice(-60).join(','),
      },
    }),
  toplists: (platform: Platform) =>
    apiRequest<{ items: PlaylistSummary[] }>('/api/toplists', { query: { platform } }),
  toplist: (platform: Platform, id: string, page = 1, limit = 100) =>
    apiRequest<CollectionDetail>(`/api/toplist/${platform}/${encodeURIComponent(id)}`, {
      query: { page, limit },
    }),
  collection: (platform: Platform, id: string, page = 1, limit = 100) =>
    apiRequest<CollectionDetail>(`/api/collection/${platform}/${encodeURIComponent(id)}`, {
      query: { page, limit },
    }),
};

/* ------------------------------ 偏好 ------------------------------ */

/**
 * 云端偏好。只在用户把存储位置选成「云端」时才会调用；
 * 「仅本机」模式下这些接口完全不会被触碰。
 */
export const preferenceApi = {
  list: () => apiRequest<{ items: PreferenceEntry[] }>('/api/preferences'),
  put: (key: string, value: unknown) =>
    apiRequest<PreferenceEntry>(`/api/preferences/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: { value },
    }),
  remove: (key: string) =>
    apiRequest<{ ok: boolean }>(`/api/preferences/${encodeURIComponent(key)}`, { method: 'DELETE' }),
};

/* ------------------------------ 音乐库 ------------------------------ */

export const libraryApi = {
  listPlaylists: () => apiRequest<{ items: Playlist[] }>('/api/playlists'),
  createPlaylist: (name: string, description?: string) =>
    apiRequest<{ playlist: Playlist }>('/api/playlists', { method: 'POST', body: { name, description } }),
  getPlaylist: (id: string) =>
    apiRequest<{ playlist: Playlist; items: UnifiedTrack[] }>(`/api/playlists/${id}`),
  updatePlaylist: (id: string, input: { name?: string; description?: string }) =>
    apiRequest<{ ok: boolean }>(`/api/playlists/${id}`, { method: 'PATCH', body: input }),
  deletePlaylist: (id: string) => apiRequest<{ ok: boolean }>(`/api/playlists/${id}`, { method: 'DELETE' }),
  addTrack: (id: string, track: UnifiedTrack) =>
    apiRequest<{ added: boolean; trackCount: number }>(`/api/playlists/${id}/tracks`, {
      method: 'POST',
      body: { track },
    }),
  removeTrack: (id: string, platform: Platform, trackId: string) =>
    apiRequest<{ ok: boolean; trackCount: number }>(
      `/api/playlists/${id}/tracks/${platform}/${encodeURIComponent(trackId)}`,
      { method: 'DELETE' },
    ),

  listFavorites: () => apiRequest<{ items: UnifiedTrack[]; keys: string[] }>('/api/favorites'),
  setFavorite: (track: UnifiedTrack, favorite: boolean) =>
    apiRequest<{ favorite: boolean }>('/api/favorites', { method: 'POST', body: { track, favorite } }),

  listHistory: (limit = 100) => apiRequest<{ items: UnifiedTrack[] }>('/api/history', { query: { limit } }),
  recordPlay: (track: UnifiedTrack) => apiRequest<{ ok: boolean }>('/api/history', { method: 'POST', body: { track } }),
  clearHistory: () => apiRequest<{ ok: boolean }>('/api/history', { method: 'DELETE' }),
};

/**
 * 平台账号自己的音乐库（**只读**）。
 *
 * 与 libraryApi 是两套数据：这里读的是绑定账号在平台上的收藏与歌单，只展示 ——
 * 不写回平台，也不会同步进 Sakura 的本地库。没绑定账号时网关会直接拒绝（400）。
 */
export const platformApi = {
  playlists: (platform: Platform) =>
    apiRequest<{ items: PlaylistSummary[] }>(`/api/platform/${platform}/playlists`),

  /** 把平台上的某张歌单复制成本地歌单（单向，不覆盖同名）。 */
  importPlaylist: (platform: Platform, id: string) =>
    apiRequest<PlatformImportResult>(
      `/api/platform/${platform}/playlists/${encodeURIComponent(id)}/import`,
      { method: 'POST' },
    ),
};
