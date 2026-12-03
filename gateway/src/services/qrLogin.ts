/**
 * 扫码登录。
 *
 * 网页 / 桌面端创建一次性二维码（token），手机端已登录后扫码并确认，
 * 最后由创建方用同一个 token 换会话。三端共享同一套状态机：
 *
 *   pending ──手机扫码──► scanned ──手机确认──► confirmed ──创建方换取──► consumed
 *      └──────────────── 过期 / 取消 ────────────────► expired / cancelled
 *
 * token 只出现在二维码里，服务端存 sha256；换取登录用条件更新，保证只能消费一次。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { execute, one } from '../db';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { loginByUserId, type PublicUser, type UserRow } from './users';

const QR_TTL_MS = 2 * 60 * 1000;

export const QR_LOGIN_SCHEME = 'sakura-music';

export type QrLoginStatus =
  | 'pending'
  | 'scanned'
  | 'confirmed'
  | 'consumed'
  | 'expired'
  | 'cancelled';

export interface QrDeviceInfo {
  /** 已归纳好的展示名，例如「Chrome · Windows」。 */
  name: string;
  userAgent: string;
  ip: string;
  createdAt: string;
}

export interface QrLoginState {
  status: QrLoginStatus;
  expiresAt: string;
  device: QrDeviceInfo;
  /** 已扫码时返回，让创建方看到是谁扫的。 */
  user: { username: string; nickname: string; avatar: string | null } | null;
}

export interface QrCreateResult {
  token: string;
  /** 二维码内容，手机端按 scheme 解析。 */
  payload: string;
  expiresAt: string;
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function readToken(raw: unknown): string {
  const token = String(raw ?? '').trim();
  // base64url 32 字节固定 43 位；放宽一点，但不允许空串/超长值打到数据库。
  if (token.length < 20 || token.length > 100) {
    throw notFound('二维码不存在或已失效', 'qr_not_found');
  }
  return token;
}

function toIso(value: Date | string): string {
  return new Date(value).toISOString();
}

interface QrRow {
  status: string;
  user_id: string | null;
  user_agent: string;
  ip: string;
  created_at: Date | string;
  expires_at: Date | string;
  username: string | null;
  nickname: string | null;
  avatar: string | null;
}

const QR_SELECT = `
  select q.status, q.user_id, q.user_agent, q.ip, q.created_at, q.expires_at,
         u.username, u.nickname, u.avatar
    from qr_login_requests q
    left join users u on u.id = q.user_id
   where q.token_hash = $1`;

function effectiveStatus(row: QrRow): QrLoginStatus {
  if (row.status === 'pending' || row.status === 'scanned' || row.status === 'confirmed') {
    if (new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
  }
  return row.status as QrLoginStatus;
}

/** 把 UA 归纳成「客户端 · 平台」，信息不足时给出比较诚实的兜底。 */
export function describeDevice(userAgent: string): string {
  const ua = String(userAgent ?? '').trim();
  if (!ua) return '未知设备';

  /*
   * 统一格式：`SakuraMusic/<版本> (<Client>; <Platform>; <Extra>)`。
   * 网页端不能用这个格式改浏览器 UA，改由 `X-Sakura-Client` 头携带同样的内容。
   */
  const tagged = ua.match(/^SakuraMusic(?:\/([^\s(]+))?\s*\(([^)]*)\)/i);
  if (tagged) {
    const parts = tagged[2]
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    const client = (parts[0] ?? '').toLowerCase();
    const platform = parts[1] ?? '';
    const extra = parts[2] ?? '';
    if (client === 'desktop') {
      return platform ? `桌面客户端 · ${platform}` : '桌面客户端';
    }
    if (client === 'android') {
      const version = /^\d/.test(platform) ? `Android ${platform}` : platform || 'Android';
      return `安卓客户端 · ${version}`;
    }
    if (client === 'web') {
      const details = [platform, extra].filter(Boolean).join(' · ');
      return details ? `网页端 · ${details}` : '网页端';
    }
  }

  // 旧版客户端：已发布的桌面端 / 安卓端，历史会话仍要能认出来。
  if (/^SakuraDesktop\//i.test(ua)) return '桌面客户端';
  if (/^okhttp\//i.test(ua)) return '安卓客户端';

  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '浏览器';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X/.test(ua)
      ? 'macOS'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Android/.test(ua)
          ? 'Android'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} · ${os}` : browser;
}

function deviceOf(row: QrRow): QrDeviceInfo {
  return {
    name: describeDevice(row.user_agent),
    userAgent: row.user_agent,
    ip: row.ip,
    createdAt: toIso(row.created_at),
  };
}

async function load(token: string): Promise<QrRow> {
  const row = await one<QrRow>(QR_SELECT, [hash(readToken(token))]);
  if (!row) throw notFound('二维码不存在或已失效', 'qr_not_found');
  return row;
}

export async function createQrLogin(request: FastifyRequest): Promise<QrCreateResult> {
  // 顺手清理早已过期的行，避免表无限增长；保留窗口内的行用于状态查询。
  await execute(`delete from qr_login_requests where expires_at < now() - interval '10 minutes'`);

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + QR_TTL_MS);
  // 与登录会话同一套客户端标识：网页端优先用自定义头，桌面 / 安卓用 UA。
  const clientTag = String(request.headers['x-sakura-client'] ?? '').trim();
  const userAgent = (clientTag || String(request.headers['user-agent'] ?? '')).slice(0, 255);
  await execute(
    `insert into qr_login_requests (token_hash, status, user_agent, ip, expires_at)
     values ($1, 'pending', $2, $3, $4)`,
    [hash(token), userAgent, String(request.ip ?? '').slice(0, 64), expiresAt],
  );
  return {
    token,
    payload: `${QR_LOGIN_SCHEME}://qr-login?token=${token}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function qrStatus(token: string): Promise<QrLoginState> {
  const row = await load(token);
  return {
    status: effectiveStatus(row),
    expiresAt: toIso(row.expires_at),
    device: deviceOf(row),
    user:
      row.user_id && row.username
        ? { username: row.username, nickname: row.nickname ?? row.username, avatar: row.avatar }
        : null,
  };
}

/** 手机端扫码：绑定当前登录账号，等待用户确认。 */
export async function scanQr(rawToken: string, user: UserRow): Promise<QrDeviceInfo> {
  const tokenHash = hash(readToken(rawToken));
  const updated = await execute(
    `update qr_login_requests
        set status = 'scanned', user_id = $2, scanned_at = now()
      where token_hash = $1
        and expires_at > now()
        and status in ('pending', 'scanned')
        and (user_id is null or user_id = $2)`,
    [tokenHash, user.id],
  );
  if (updated === 0) await explainFailure(tokenHash, user.id);

  const row = await load(rawToken);
  return deviceOf(row);
}

/** 手机端确认：只有扫码的那个账号可以确认。 */
export async function confirmQr(rawToken: string, user: UserRow): Promise<void> {
  const tokenHash = hash(readToken(rawToken));
  const existing = await one<QrRow>(QR_SELECT, [tokenHash]);
  if (!existing) throw notFound('二维码不存在或已失效', 'qr_not_found');
  // 重复确认（双击 / 客户端重试）直接按成功处理，别把已经完成的状态报成失败。
  if (existing.status === 'confirmed' && existing.user_id === user.id) return;

  const updated = await execute(
    `update qr_login_requests
        set status = 'confirmed', user_id = $2, confirmed_at = now()
      where token_hash = $1
        and expires_at > now()
        and status = 'scanned'
        and user_id = $2`,
    [tokenHash, user.id],
  );
  if (updated === 0) await explainFailure(tokenHash, user.id);
}

/** 创建方取消（换一张二维码 / 关闭登录页）。 */
export async function cancelQr(rawToken: string): Promise<void> {
  await execute(
    `update qr_login_requests
        set status = 'cancelled'
      where token_hash = $1 and status in ('pending', 'scanned')`,
    [hash(readToken(rawToken))],
  );
}

/** 创建方用已确认的二维码换取会话；条件更新保证只能消费一次。 */
export async function consumeQr(
  request: FastifyRequest,
  reply: FastifyReply,
  rawToken: string,
): Promise<PublicUser> {
  const tokenHash = hash(readToken(rawToken));
  const row = await one<{ user_id: string }>(
    `update qr_login_requests
        set status = 'consumed'
      where token_hash = $1 and status = 'confirmed' and expires_at > now()
      returning user_id`,
    [tokenHash],
  );
  if (!row) return explainFailure(tokenHash, null);
  return loginByUserId(request, reply, String(row.user_id));
}

/** 更新失败时补一次查询，把「过期 / 已用 / 被别人扫了」说清楚。 */
async function explainFailure(tokenHash: string, userId: string | null): Promise<never> {
  const row = await one<QrRow>(QR_SELECT, [tokenHash]);
  if (!row) throw notFound('二维码不存在或已失效', 'qr_not_found');
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw badRequest('二维码已过期，请刷新后重新扫码', 'qr_expired');
  }
  if (row.status === 'cancelled') throw badRequest('二维码已被取消，请刷新后重试', 'qr_cancelled');
  if (row.status === 'consumed') throw badRequest('二维码已被使用，请刷新后重试', 'qr_used');
  if (row.status === 'confirmed' && !userId) {
    throw badRequest('二维码还没准备好，请稍后重试', 'qr_not_ready');
  }
  if (row.user_id && userId && row.user_id !== userId) {
    throw forbidden('这个二维码已被其他账号扫描', 'qr_claimed');
  }
  throw badRequest('二维码状态已变化，请刷新后重试', 'qr_conflict');
}
