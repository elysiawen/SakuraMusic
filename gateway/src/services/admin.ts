/**
 * 管理后台：数据看板、用户管理、共享与凭据管理。
 *
 * 所有接口只对 `users.role = 'admin'` 开放，路由层统一先过 `requireAdmin`。
 * 这里的 DTO 与 `PublicUser` 刻意分开：管理员能看到禁用态、各表统计等
 * 普通接口不需要（也不应该）暴露的字段，避免影响桌面端/安卓端的反序列化。
 */
import type { FastifyRequest } from 'fastify';
import { execute, one, query } from '../db';
import { hashPassword } from '../lib/crypto';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { disconnectDevice, disconnectUserDevices, snapshotDevices, type DeviceKind } from './connect';
import { requireUser, type UserRow } from './users';

/** 管理员鉴权：先确认已登录，再确认角色。 */
export async function requireAdmin(request: FastifyRequest): Promise<UserRow> {
  const user = await requireUser(request);
  if (user.role !== 'admin') throw forbidden('需要管理员权限', 'admin_required');
  return user;
}

/** pg 把 int8/numeric 都取成字符串，统一转成 JSON 里的 number。 */
function toNum(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}

function toIso(value: Date | string | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

/** 路径参数里的自增 id：非纯数字直接按「资源不存在」处理。 */
function parseId(raw: unknown, message: string, code: string): string {
  const id = String(raw ?? '').trim();
  if (!/^\d+$/.test(id)) throw notFound(message, code);
  return id;
}

/* ------------------------------------------------------------------ */
/* 数据看板                                                            */
/* ------------------------------------------------------------------ */

export interface AdminOverview {
  users: { total: number; admins: number; disabled: number; newToday: number; activeToday: number };
  sessions: { active: number };
  plays: { today: number; week: number };
  credentials: { platform: string; status: string; count: number }[];
  shares: { active: number; pendingInvites: number };
  togetherSeconds: number;
  platformPlays: { platform: string; plays: number }[];
  topTracks: {
    platform: string;
    trackId: string;
    title: string;
    artists: string;
    plays: number;
  }[];
}

/**
 * 看板统计。
 * 各口径统一用 `(date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai')` 表示「今天」、`now() - interval '7 days'` 表示近 7 天，
 * 与数据库时区保持一致（timestamptz 按会话时区解释 now()）。
 */
export async function overview(): Promise<AdminOverview> {
  const row = await one<{
    users_total: string;
    users_admins: string;
    users_disabled: string;
    users_new_today: string;
    users_active_today: string;
    sessions_active: string;
    plays_today: string;
    plays_week: string;
    shares_active: string;
    pending_invites: string;
    together_seconds: string;
  }>(
    `select
       (select count(*) from users)::text as users_total,
       (select count(*) from users where role = 'admin')::text as users_admins,
       (select count(*) from users where disabled_at is not null)::text as users_disabled,
       (select count(*) from users where created_at >= (date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai'))::text as users_new_today,
       (select count(distinct user_id) from play_history
         where played_at >= (date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai'))::text as users_active_today,
       (select count(*) from sessions where expires_at > now())::text as sessions_active,
       -- 播放次数按事件行数算：play_history 每次播放一行，所以 count(*) 就是播放次数。
       (select count(*) from play_history
         where played_at >= (date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai'))::text as plays_today,
       (select count(*) from play_history
         where played_at >= now() - interval '7 days')::text as plays_week,
       (select count(*) from vip_shares)::text as shares_active,
       (select count(*) from vip_share_invites
         where claimed_at is null and expires_at > now())::text as pending_invites,
       (select coalesce(sum(seconds), 0) from together_durations)::text as together_seconds`,
  );

  const credentialRows = await query<{ platform: string; status: string; count: string }>(
    `select platform, status, count(*)::text as count
       from credentials
      group by platform, status
      order by platform, status`,
  );

  const platformRows = await query<{ platform: string; plays: string }>(
    `select platform, count(*)::text as plays
       from play_history
      where played_at >= now() - interval '7 days'
      group by platform
      order by count(*) desc`,
  );

  const trackRows = await query<{
    platform: string;
    track_id: string;
    title: string;
    artists: string;
    plays: string;
  }>(
    `select platform, track_id, title, artists, count(*)::text as plays
       from play_history
      where played_at >= now() - interval '7 days'
      group by platform, track_id, title, artists
      order by count(*) desc
      limit 10`,
  );

  return {
    users: {
      total: toNum(row?.users_total),
      admins: toNum(row?.users_admins),
      disabled: toNum(row?.users_disabled),
      newToday: toNum(row?.users_new_today),
      activeToday: toNum(row?.users_active_today),
    },
    sessions: { active: toNum(row?.sessions_active) },
    plays: { today: toNum(row?.plays_today), week: toNum(row?.plays_week) },
    credentials: credentialRows.map((item) => ({
      platform: item.platform,
      status: item.status,
      count: toNum(item.count),
    })),
    shares: {
      active: toNum(row?.shares_active),
      pendingInvites: toNum(row?.pending_invites),
    },
    togetherSeconds: toNum(row?.together_seconds),
    platformPlays: platformRows.map((item) => ({
      platform: item.platform,
      plays: toNum(item.plays),
    })),
    topTracks: trackRows.map((item) => ({
      platform: item.platform,
      trackId: item.track_id,
      title: item.title,
      artists: item.artists,
      plays: toNum(item.plays),
    })),
  };
}

/* ------------------------------------------------------------------ */
/* 用户管理                                                            */
/* ------------------------------------------------------------------ */

export interface AdminUserItem {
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

interface UserItemRow {
  id: string;
  username: string;
  nickname: string;
  avatar: string | null;
  role: string;
  created_at: Date | string;
  disabled_at: Date | string | null;
  plays: string;
  last_played_at: Date | string | null;
  favorites: string;
  playlists: string;
  sessions: string;
}

/**
 * 用户行 + 四个子查询统计（播放数、最近播放、收藏数、歌单数、活跃会话数）。
 * 会话数只算未过期的：过期行虽然会被启动时清理，但运行期也可能留下。
 */
const USER_SELECT = `
  select u.id, u.username, u.nickname, u.avatar, u.role, u.created_at, u.disabled_at,
         (select count(*) from play_history p where p.user_id = u.id)::text as plays,
         (select max(p.played_at) from play_history p where p.user_id = u.id) as last_played_at,
         (select count(*) from favorites f where f.user_id = u.id)::text as favorites,
         (select count(*) from playlists l where l.user_id = u.id)::text as playlists,
         (select count(*) from sessions s
           where s.user_id = u.id and s.expires_at > now())::text as sessions
    from users u`;

function toUserItem(row: UserItemRow): AdminUserItem {
  return {
    id: String(row.id),
    username: row.username,
    nickname: row.nickname,
    avatar: row.avatar,
    role: row.role,
    createdAt: new Date(row.created_at).toISOString(),
    disabledAt: toIso(row.disabled_at),
    plays: toNum(row.plays),
    lastPlayedAt: toIso(row.last_played_at),
    favorites: toNum(row.favorites),
    playlists: toNum(row.playlists),
    sessions: toNum(row.sessions),
  };
}

export interface ListUsersParams {
  /** 已 trim；为空表示不过滤。 */
  query: string;
  role: string | null;
  status: 'active' | 'disabled' | null;
  page: number;
  limit: number;
}

export interface AdminUserList {
  items: AdminUserItem[];
  total: number;
  page: number;
  limit: number;
}

/** 用户列表：条件全部参数化，按注册时间倒序。 */
export async function listUsers(params: ListUsersParams): Promise<AdminUserList> {
  const where: string[] = [];
  const values: unknown[] = [];

  if (params.query) {
    values.push(`%${params.query}%`);
    where.push(`(u.username ilike $${values.length} or u.nickname ilike $${values.length})`);
  }
  if (params.role) {
    values.push(params.role);
    where.push(`u.role = $${values.length}`);
  }
  if (params.status === 'active') where.push('u.disabled_at is null');
  if (params.status === 'disabled') where.push('u.disabled_at is not null');

  const clause = where.length > 0 ? ` where ${where.join(' and ')}` : '';
  const offset = (params.page - 1) * params.limit;

  const countRow = await one<{ count: string }>(
    `select count(*)::text as count from users u${clause}`,
    values,
  );

  const rows = await query<UserItemRow>(
    `${USER_SELECT}${clause} order by u.created_at desc limit $${values.length + 1} offset $${values.length + 2}`,
    [...values, params.limit, offset],
  );

  return {
    items: rows.map(toUserItem),
    total: toNum(countRow?.count),
    page: params.page,
    limit: params.limit,
  };
}

export interface AdminShareUser {
  userId: string;
  username: string;
  nickname: string;
  avatar: string | null;
}

export interface AdminShareGrant {
  id: string;
  platform: string;
  createdAt: string;
  user: AdminShareUser;
}

export interface AdminUserDetail {
  user: AdminUserItem;
  credentials: {
    platform: string;
    status: string;
    lastError: string | null;
    lastCheckedAt: string | null;
    updatedAt: string;
  }[];
  outgoing: AdminShareGrant[];
  incoming: AdminShareGrant[];
  recentPlays: { platform: string; title: string; artists: string; playedAt: string }[];
}

function toShareUser(row: {
  user_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
}): AdminShareUser {
  return {
    userId: String(row.user_id),
    username: row.username,
    nickname: row.nickname,
    avatar: row.avatar ?? null,
  };
}

/** 用户详情：基础信息 + 凭据（绝不含 iv/tag/ciphertext）+ 借出/借入共享 + 最近播放。 */
export async function getUserDetail(userIdRaw: string): Promise<AdminUserDetail> {
  const userId = parseId(userIdRaw, '用户不存在', 'user_not_found');

  const userRow = await one<UserItemRow>(`${USER_SELECT} where u.id = $1`, [userId]);
  if (!userRow) throw notFound('用户不存在', 'user_not_found');

  const credentialRows = await query<{
    platform: string;
    status: string;
    last_error: string | null;
    last_checked_at: Date | string | null;
    updated_at: Date | string;
  }>(
    `select platform, status, last_error, last_checked_at, updated_at
       from credentials
      where user_id = $1
      order by platform`,
    [userId],
  );

  const outgoingRows = await query<{
    id: string;
    platform: string;
    created_at: Date | string;
    user_id: string;
    username: string;
    nickname: string;
    avatar: string | null;
  }>(
    `select s.id, s.platform, s.created_at, u.id as user_id, u.username, u.nickname, u.avatar
       from vip_shares s
       join users u on u.id = s.grantee_user_id
      where s.owner_user_id = $1
      order by s.created_at desc`,
    [userId],
  );

  const incomingRows = await query<{
    id: string;
    platform: string;
    created_at: Date | string;
    user_id: string;
    username: string;
    nickname: string;
    avatar: string | null;
  }>(
    `select s.id, s.platform, s.created_at, u.id as user_id, u.username, u.nickname, u.avatar
       from vip_shares s
       join users u on u.id = s.owner_user_id
      where s.grantee_user_id = $1
      order by s.created_at desc`,
    [userId],
  );

  // 刻意**不**去重：管理员看的是「这个用户最近做了 20 次什么播放动作」，
  // 保留事件流才能看出刷歌/异常行为。用户自己的历史列表（library.listHistory）
  // 才按曲目去重 —— 那是「我最近听过什么」，两种视角不同，口径也就不该一样。
  const playRows = await query<{
    platform: string;
    title: string;
    artists: string;
    played_at: Date | string;
  }>(
    `select platform, title, artists, played_at
       from play_history
      where user_id = $1
      order by played_at desc
      limit 20`,
    [userId],
  );

  return {
    user: toUserItem(userRow),
    credentials: credentialRows.map((row) => ({
      platform: row.platform,
      status: row.status,
      lastError: row.last_error ?? null,
      lastCheckedAt: toIso(row.last_checked_at),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    outgoing: outgoingRows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      createdAt: new Date(row.created_at).toISOString(),
      user: toShareUser(row),
    })),
    incoming: incomingRows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      createdAt: new Date(row.created_at).toISOString(),
      user: toShareUser(row),
    })),
    recentPlays: playRows.map((row) => ({
      platform: row.platform,
      title: row.title,
      artists: row.artists,
      playedAt: new Date(row.played_at).toISOString(),
    })),
  };
}

async function adminCount(): Promise<number> {
  const row = await one<{ count: string }>(
    `select count(*)::text as count from users where role = 'admin'`,
  );
  return toNum(row?.count);
}

export interface UpdateUserInput {
  nickname?: unknown;
  role?: unknown;
  disabled?: unknown;
}

/**
 * 修改角色 / 禁用状态。
 *
 * 规则：
 *  - 管理员不能改自己的角色、不能禁用自己（防止把自己锁在门外）；
 *  - 任何操作后都必须至少留一个 admin；
 *  - 禁用时强制下线，并撤销其作为供方的共享、作废其未领取的邀请码
 *    —— 账号都停用了，继续把会员借给别人没有道理。
 */
export async function updateUser(
  actorId: string,
  targetIdRaw: string,
  input: UpdateUserInput,
): Promise<void> {
  const targetId = parseId(targetIdRaw, '用户不存在', 'user_not_found');

  const role = input.role;
  if (role !== undefined && role !== 'admin' && role !== 'user') {
    throw badRequest('角色只能是 admin 或 user', 'invalid_role');
  }
  if (input.disabled !== undefined && typeof input.disabled !== 'boolean') {
    throw badRequest('disabled 必须是布尔值', 'invalid_body');
  }

  // 昵称与用户自己的资料页保持同一套规则：trim 后 1-32 位。
  if (input.nickname !== undefined && typeof input.nickname !== 'string') {
    throw badRequest('昵称格式不正确', 'invalid_nickname');
  }
  const nickname =
    input.nickname === undefined ? undefined : input.nickname.trim();
  if (nickname !== undefined && (nickname.length < 1 || nickname.length > 32)) {
    throw badRequest('昵称长度需为 1-32 位', 'invalid_nickname');
  }

  if (role === undefined && input.disabled === undefined && nickname === undefined) {
    throw badRequest('没有需要修改的内容', 'empty_update');
  }

  const self = String(actorId) === targetId;
  if (self && (role !== undefined || input.disabled === true)) {
    throw badRequest('不能修改自己的角色或禁用自己', 'cannot_modify_self');
  }

  const target = await one<{ id: string; role: string; disabled_at: Date | string | null }>(
    `select id, role, disabled_at from users where id = $1`,
    [targetId],
  );
  if (!target) throw notFound('用户不存在', 'user_not_found');

  const nextRole = (role as string | undefined) ?? target.role;
  const nextDisabled =
    input.disabled === undefined ? target.disabled_at !== null : (input.disabled as boolean);

  // 只有「原本是启用中的 admin，且本次会变成非 admin 或停用」才可能减少可用管理员。
  const losesAdmin =
    target.role === 'admin' &&
    (nextRole !== 'admin' || (nextDisabled && target.disabled_at === null));
  if (losesAdmin && (await adminCount()) <= 1) {
    throw badRequest('至少需要保留一个管理员', 'last_admin');
  }

  const disabledAt = nextDisabled ? new Date(target.disabled_at ?? Date.now()) : null;
  await execute(
    `update users
        set nickname = coalesce($2, nickname),
            role = $3,
            disabled_at = $4,
            updated_at = now()
      where id = $1`,
    [targetId, nickname ?? null, nextRole, disabledAt],
  );

  if (nextDisabled) {
    await execute('delete from sessions where user_id = $1', [targetId]);
    await execute('delete from vip_shares where owner_user_id = $1', [targetId]);
    await execute(
      'delete from vip_share_invites where owner_user_id = $1 and claimed_at is null',
      [targetId],
    );
    // SSE 长连接不依赖会话表，禁用后也要把它名下的设备一并摘掉。
    disconnectUserDevices(targetId);
  }
}

/** 管理员重置密码：改散列并踢掉该用户所有会话。 */
export async function resetPassword(targetIdRaw: string, password: unknown): Promise<void> {
  const targetId = parseId(targetIdRaw, '用户不存在', 'user_not_found');
  if (typeof password !== 'string' || password.length < 8) {
    throw badRequest('密码长度至少 8 位', 'weak_password');
  }

  const affected = await execute(
    `update users set password_hash = $2, updated_at = now() where id = $1`,
    [targetId, await hashPassword(password)],
  );
  if (affected === 0) throw notFound('用户不存在', 'user_not_found');
  await execute('delete from sessions where user_id = $1', [targetId]);
  disconnectUserDevices(targetId);
}

/** 管理员删除用户：依赖外键级联清空其余数据。 */
export async function deleteUser(actorId: string, targetIdRaw: string): Promise<void> {
  const targetId = parseId(targetIdRaw, '用户不存在', 'user_not_found');
  if (String(actorId) === targetId) {
    throw badRequest('不能删除自己的账号', 'cannot_modify_self');
  }

  const target = await one<{ role: string }>('select role from users where id = $1', [targetId]);
  if (!target) throw notFound('用户不存在', 'user_not_found');
  if (target.role === 'admin' && (await adminCount()) <= 1) {
    throw badRequest('至少需要保留一个管理员', 'last_admin');
  }

  disconnectUserDevices(targetId);
  await execute('delete from users where id = $1', [targetId]);
}

/* ------------------------------------------------------------------ */
/* 凭据管理                                                            */
/* ------------------------------------------------------------------ */

export interface AdminCredentialItem {
  userId: string;
  username: string;
  nickname: string;
  platform: string;
  status: string;
  lastError: string | null;
  lastCheckedAt: string | null;
  updatedAt: string;
}

export interface ListCredentialsParams {
  platform: string | null;
  status: string | null;
  page: number;
  limit: number;
}

export interface AdminCredentialList {
  items: AdminCredentialItem[];
  total: number;
  page: number;
  limit: number;
}

/** 全站凭据列表：只取元信息，加密字段（iv/tag/ciphertext）一律不进查询。 */
export async function listCredentials(
  params: ListCredentialsParams,
): Promise<AdminCredentialList> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (params.platform) {
    values.push(params.platform);
    where.push(`c.platform = $${values.length}`);
  }
  if (params.status) {
    values.push(params.status);
    where.push(`c.status = $${values.length}`);
  }
  const clause = where.length > 0 ? ` where ${where.join(' and ')}` : '';
  const offset = (params.page - 1) * params.limit;

  const countRow = await one<{ count: string }>(
    `select count(*)::text as count from credentials c${clause}`,
    values,
  );

  const rows = await query<{
    user_id: string;
    username: string;
    nickname: string;
    platform: string;
    status: string;
    last_error: string | null;
    last_checked_at: Date | string | null;
    updated_at: Date | string;
  }>(
    `select u.id as user_id, u.username, u.nickname,
            c.platform, c.status, c.last_error, c.last_checked_at, c.updated_at
       from credentials c
       join users u on u.id = c.user_id${clause}
      order by c.updated_at desc
      limit $${values.length + 1} offset $${values.length + 2}`,
    [...values, params.limit, offset],
  );

  return {
    items: rows.map((row) => ({
      userId: String(row.user_id),
      username: row.username,
      nickname: row.nickname,
      platform: row.platform,
      status: row.status,
      lastError: row.last_error ?? null,
      lastCheckedAt: toIso(row.last_checked_at),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    total: toNum(countRow?.count),
    page: params.page,
    limit: params.limit,
  };
}

/* ------------------------------------------------------------------ */
/* 共享管理                                                            */
/* ------------------------------------------------------------------ */

export interface AdminVipShareItem {
  id: string;
  platform: string;
  createdAt: string;
  owner: AdminShareUser;
  grantee: AdminShareUser;
}

export interface AdminVipInviteItem {
  id: string;
  platform: string;
  createdAt: string;
  expiresAt: string;
  owner: AdminShareUser;
}

export interface AdminVipShares {
  shares: AdminVipShareItem[];
  invites: AdminVipInviteItem[];
}

/** 全站生效共享 + 未领取且未过期的邀请码（各取最近 200 条）。 */
export async function listVipShares(): Promise<AdminVipShares> {
  const shareRows = await query<{
    id: string;
    platform: string;
    created_at: Date | string;
    owner_id: string;
    owner_username: string;
    owner_nickname: string;
    owner_avatar: string | null;
    grantee_id: string;
    grantee_username: string;
    grantee_nickname: string;
    grantee_avatar: string | null;
  }>(
    `select s.id, s.platform, s.created_at,
            o.id as owner_id, o.username as owner_username,
            o.nickname as owner_nickname, o.avatar as owner_avatar,
            g.id as grantee_id, g.username as grantee_username,
            g.nickname as grantee_nickname, g.avatar as grantee_avatar
       from vip_shares s
       join users o on o.id = s.owner_user_id
       join users g on g.id = s.grantee_user_id
      order by s.created_at desc
      limit 200`,
  );

  const inviteRows = await query<{
    id: string;
    platform: string;
    created_at: Date | string;
    expires_at: Date | string;
    owner_id: string;
    owner_username: string;
    owner_nickname: string;
    owner_avatar: string | null;
  }>(
    `select i.id, i.platform, i.created_at, i.expires_at,
            o.id as owner_id, o.username as owner_username,
            o.nickname as owner_nickname, o.avatar as owner_avatar
       from vip_share_invites i
       join users o on o.id = i.owner_user_id
      where i.claimed_at is null and i.expires_at > now()
      order by i.created_at desc
      limit 200`,
  );

  return {
    shares: shareRows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      createdAt: new Date(row.created_at).toISOString(),
      owner: toShareUser({
        user_id: row.owner_id,
        username: row.owner_username,
        nickname: row.owner_nickname,
        avatar: row.owner_avatar,
      }),
      grantee: toShareUser({
        user_id: row.grantee_id,
        username: row.grantee_username,
        nickname: row.grantee_nickname,
        avatar: row.grantee_avatar,
      }),
    })),
    invites: inviteRows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      owner: toShareUser({
        user_id: row.owner_id,
        username: row.owner_username,
        nickname: row.owner_nickname,
        avatar: row.owner_avatar,
      }),
    })),
  };
}

/** 管理员删除任意一条共享。 */
export async function deleteVipShare(shareIdRaw: string): Promise<void> {
  const shareId = parseId(shareIdRaw, '共享不存在或已停用', 'vip_share_not_found');
  const affected = await execute('delete from vip_shares where id = $1', [shareId]);
  if (affected === 0) throw notFound('共享不存在或已停用', 'vip_share_not_found');
}

/** 管理员作废一个未领取的邀请码（已领过的是历史记录，不再删除）。 */
export async function deleteVipShareInvite(inviteIdRaw: string): Promise<void> {
  const inviteId = parseId(
    inviteIdRaw,
    '邀请码不存在或已被领取',
    'vip_share_invite_not_found',
  );
  const affected = await execute(
    'delete from vip_share_invites where id = $1 and claimed_at is null',
    [inviteId],
  );
  if (affected === 0) throw notFound('邀请码不存在或已被领取', 'vip_share_invite_not_found');
}

/* ------------------------------------------------------------------ */
/* 登录会话                                                            */
/* ------------------------------------------------------------------ */

export interface AdminSessionItem {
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
  items: AdminSessionItem[];
  total: number;
  page: number;
  pageCount: number;
}

export interface ListSessionsParams {
  query: string;
  status: 'active' | 'expired' | null;
  page: number;
  limit: number;
}

/**
 * 全站登录会话。
 *
 * 只取元信息，`token_hash` 永远不出现在 DTO 里 —— 它是能直接冒充用户的凭据。
 * 「已过期」按 `expires_at` 现算，不依赖有没有人清理过。
 */
export async function listSessions(params: ListSessionsParams): Promise<AdminSessionList> {
  const where: string[] = [];
  const values: unknown[] = [];

  if (params.query) {
    values.push(`%${params.query}%`);
    where.push(`(u.username ilike $${values.length} or u.nickname ilike $${values.length})`);
  }
  if (params.status === 'active') where.push('s.expires_at > now()');
  if (params.status === 'expired') where.push('s.expires_at <= now()');

  const clause = where.length > 0 ? ` where ${where.join(' and ')}` : '';
  const offset = (params.page - 1) * params.limit;

  const countRow = await one<{ count: string }>(
    `select count(*)::text as count
       from sessions s
       join users u on u.id = s.user_id${clause}`,
    values,
  );

  const rows = await query<{
    id: string;
    user_id: string;
    username: string;
    nickname: string;
    user_agent: string | null;
    created_at: Date | string;
    expires_at: Date | string;
    expired: boolean;
  }>(
    `select s.id::text as id,
            s.user_id::text as user_id,
            u.username,
            u.nickname,
            s.user_agent,
            s.created_at,
            s.expires_at,
            (s.expires_at <= now()) as expired
       from sessions s
       join users u on u.id = s.user_id${clause}
      order by s.created_at desc
      limit $${values.length + 1} offset $${values.length + 2}`,
    [...values, params.limit, offset],
  );

  const total = toNum(countRow?.count);
  return {
    items: rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      username: row.username,
      nickname: row.nickname,
      userAgent: row.user_agent,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      expired: Boolean(row.expired),
    })),
    total,
    page: params.page,
    pageCount: Math.max(1, Math.ceil(total / params.limit)),
  };
}

/** 强制下线：删掉一条会话，下一次请求即 401。 */
export async function revokeSession(sessionIdRaw: string): Promise<void> {
  const sessionId = parseId(sessionIdRaw, '会话不存在或已过期', 'session_not_found');
  const affected = await execute('delete from sessions where id = $1', [sessionId]);
  if (affected === 0) throw notFound('会话不存在或已过期', 'session_not_found');
}

/* ------------------------------------------------------------------ */
/* 在线设备                                                            */
/* ------------------------------------------------------------------ */

export interface AdminDeviceItem {
  userId: string;
  username: string;
  nickname: string;
  deviceId: string;
  name: string;
  kind: string;
  connectedAt: string;
  playing: boolean;
  track: string | null;
  artists: string | null;
  lastReportAt: string | null;
}

export interface AdminDeviceList {
  items: AdminDeviceItem[];
  total: number;
  page: number;
  pageCount: number;
}

/** 设备形态筛选：web / android / windows / macos / linux。 */
export type AdminDeviceKindFilter = DeviceKind;

function matchesKindFilter(kind: string, filter: AdminDeviceKindFilter): boolean {
  return kind === filter;
}

export interface ListDevicesParams {
  query: string;
  kind: AdminDeviceKindFilter | null;
  page: number;
  limit: number;
}

/**
 * 全站在线设备。
 *
 * 设备表是内存里的 SSE 连接，不落库；这里取一份快照再补齐用户名/昵称。
 * 已注销但连接还没断的设备会显示为「未知用户」，仍然可以强制断开。
 */
export async function listDevices(params: ListDevicesParams): Promise<AdminDeviceList> {
  const snapshots = snapshotDevices();
  const userIds = [...new Set(snapshots.map((item) => item.userId))];

  const users = userIds.length
    ? await query<{ id: string; username: string; nickname: string }>(
        `select id::text as id, username, nickname
           from users
          where id = any($1::bigint[])`,
        [userIds],
      )
    : [];
  const byId = new Map(users.map((user) => [user.id, user]));

  const needle = params.query.toLowerCase();
  const filtered = snapshots
    .map((item): AdminDeviceItem => {
      const user = byId.get(item.userId);
      return {
        userId: item.userId,
        username: user?.username ?? '',
        nickname: user?.nickname ?? '未知用户',
        deviceId: item.deviceId,
        name: item.name,
        kind: item.kind,
        connectedAt: new Date(item.connectedAt).toISOString(),
        playing: item.state?.playing === true,
        track: item.state?.track?.title ?? null,
        artists: item.state?.track?.artists ?? null,
        lastReportAt: item.state ? new Date(item.state.positionAt).toISOString() : null,
      };
    })
    .filter((item) => {
      if (params.kind && !matchesKindFilter(item.kind, params.kind)) return false;
      if (!needle) return true;
      return [item.username, item.nickname, item.name].some((value) =>
        value.toLowerCase().includes(needle),
      );
    })
    .sort((a, b) => b.connectedAt.localeCompare(a.connectedAt));

  const total = filtered.length;
  const offset = (params.page - 1) * params.limit;
  return {
    items: filtered.slice(offset, offset + params.limit),
    total,
    page: params.page,
    pageCount: Math.max(1, Math.ceil(total / params.limit)),
  };
}

/** 管理员强制断开一台在线设备。 */
export function kickDevice(userIdRaw: string, deviceId: string): void {
  const userId = parseId(userIdRaw, '设备不在线', 'device_not_found');
  if (!disconnectDevice(userId, deviceId)) {
    throw notFound('设备不在线', 'device_not_found');
  }
}
