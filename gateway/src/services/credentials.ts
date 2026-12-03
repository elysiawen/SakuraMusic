/**
 * 凭据保险库。
 *
 * 第三方平台凭据只保存在服务端：AES-256-GCM 加密后写入 credentials 表，
 * 解密后注入上游 `Cookie` 头。客户端不再保存、也不再透传任何平台凭据。
 */
import { config } from '../config';
import { execute, one, query } from '../db';
import { open, seal } from '../lib/crypto';
import { badRequest } from '../lib/errors';
import type { AccountProfile, CredentialBundle, Platform } from '../upstream/types';
import { isPlatform } from '../upstream/types';
import * as qq from '../upstream/qq';

/** 加密存储的明文结构。 */
interface StoredBlob {
  cookie: string;
  raw?: Record<string, unknown>;
  profile: AccountProfile;
}

export interface StoredCredentialRow {
  id: string;
  platform: Platform;
  profile: AccountProfile;
  status: string;
  last_error: string | null;
  last_checked_at: Date | null;
  updated_at: Date;
}

export interface ResolvedCredential {
  platform: Platform;
  cookie: string;
  profile?: AccountProfile;
}

/* ------------------------------ 服务端 ------------------------------ */

function parseBlob(row: { ciphertext: Buffer; iv: Buffer; tag: Buffer }): StoredBlob {
  const plaintext = open(config.credentialKey, {
    iv: Buffer.from(row.iv),
    tag: Buffer.from(row.tag),
    data: Buffer.from(row.ciphertext),
  });
  return JSON.parse(plaintext) as StoredBlob;
}

export async function saveServerCredential(userId: string, bundle: CredentialBundle): Promise<void> {
  const blob: StoredBlob = { cookie: bundle.cookie, raw: bundle.raw, profile: bundle.profile };
  const sealed = seal(config.credentialKey, JSON.stringify(blob));
  await execute(
    `insert into credentials (user_id, platform, iv, tag, ciphertext, profile, status, last_error, last_checked_at, updated_at)
     values ($1, $2, $3, $4, $5, $6::jsonb, 'active', null, now(), now())
     on conflict (user_id, platform) do update set
       iv = excluded.iv,
       tag = excluded.tag,
       ciphertext = excluded.ciphertext,
       profile = excluded.profile,
       status = 'active',
       last_error = null,
       last_checked_at = now(),
       updated_at = now()`,
    [
      userId,
      bundle.platform,
      sealed.iv,
      sealed.tag,
      sealed.data,
      JSON.stringify(bundle.profile ?? {}),
    ],
  );
}

export async function deleteServerCredential(userId: string, platform: Platform): Promise<void> {
  await execute('delete from credentials where user_id = $1 and platform = $2', [userId, platform]);
}

export async function listServerCredentials(userId: string): Promise<StoredCredentialRow[]> {
  const rows = await query<{
    id: string;
    platform: string;
    profile: AccountProfile;
    status: string;
    last_error: string | null;
    last_checked_at: Date | null;
    updated_at: Date;
    iv: Buffer;
    tag: Buffer;
    ciphertext: Buffer;
  }>(
    `select id, platform, profile, status, last_error, last_checked_at, updated_at, iv, tag, ciphertext
       from credentials where user_id = $1 order by updated_at desc`,
    [userId],
  );
  return rows
    .filter((row) => isPlatform(row.platform))
    .map((row) => {
      const profile: AccountProfile = row.profile ?? { nickname: '' };
      if (row.platform === 'qq') {
        /*
         * 登录方式（QQ 扫码 / 微信扫码）现算一次，而不是只靠 profile 里存的：
         * 这次改动之前存下的老凭据，profile 里根本没有 `login` 字段，但它们一样该显示标记。
         * 代价很小（一次 AES 解一个不到 1KB 的 blob），解密失败就少个标记，不影响列表。
         */
        try {
          const login = qq.qqLoginKind(parseBlob(row).raw);
          if (login) profile.login = login;
        } catch {
          // 忽略：只是少一个标记。
        }
      }
      return {
        id: String(row.id),
        platform: row.platform as Platform,
        profile,
        status: row.status,
        last_error: row.last_error,
        last_checked_at: row.last_checked_at,
        updated_at: row.updated_at,
      };
    });
}

async function loadServerBundle(userId: string, platform: Platform): Promise<StoredBlob | null> {
  const row = await one<{ ciphertext: Buffer; iv: Buffer; tag: Buffer }>(
    'select ciphertext, iv, tag from credentials where user_id = $1 and platform = $2',
    [userId, platform],
  );
  if (!row) return null;
  try {
    return parseBlob(row);
  } catch {
    throw badRequest('凭据解密失败，可能是 CREDENTIAL_KEY 已更换，请重新绑定该平台账号', 'credential_decrypt_failed');
  }
}

/** 服务器上是否存着这个平台的凭据（用来区分「没绑过」与「刷新被上游拒绝」这两种失败）。 */
export async function hasServerCredential(userId: string, platform: Platform): Promise<boolean> {
  return (await loadServerBundle(userId, platform)) !== null;
}

/** 记录凭据异常，便于设置页提示用户重新登录。 */
export async function markCredentialError(userId: string, platform: Platform, message: string): Promise<void> {
  await execute(
    `update credentials set status = 'invalid', last_error = $3, last_checked_at = now(), updated_at = now()
      where user_id = $1 and platform = $2`,
    [userId, platform, message.slice(0, 500)],
  );
}

/* ------------------------------ 刷新 ------------------------------ */

const refreshing = new Map<string, Promise<StoredBlob | null>>();

/** QQ 音乐的 musickey 有有效期，过期前主动刷新并写回，避免用户突然无法播放。 */
function qqCredentialExpired(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) return false;
  const created = Number(raw.musickey_create_time ?? raw.musickeyCreateTime ?? 0);
  const expiresIn = Number(raw.key_expires_in ?? raw.keyExpiresIn ?? 0);
  if (!created || !expiresIn) return false;
  return Math.floor(Date.now() / 1000) >= created + expiresIn - 300;
}

export async function refreshServerCredential(
  userId: string,
  platform: Platform,
): Promise<StoredBlob | null> {
  if (platform !== 'qq') {
    // 网易云的 cookie 没有独立刷新接口，失效时由用户重新扫码。
    return loadServerBundle(userId, platform);
  }

  const lockKey = `${userId}:${platform}`;
  const inflight = refreshing.get(lockKey);
  if (inflight) return inflight;

  const task = (async (): Promise<StoredBlob | null> => {
    const current = await loadServerBundle(userId, platform);
    if (!current) return null;
    const refreshed = await qq.refreshCredential(current.cookie);
    /*
     * 上游没换出新凭据时返回 **null**，不能把旧凭据当成刷新结果交回去。
     *
     * 调用方（`/api/credentials/:platform/refresh`）靠「拿到没拿到」判断成败，交回旧凭据等于谎报成功：
     * 用户看到「凭据已刷新」，一刷新页面又变回「凭据可能已失效」（凭据压根没变）。
     * 自动刷新那条路（resolveCredential）拿到 null 会照旧沿用原凭据，行为不变。
     */
    if (!refreshed) return null;

    const cookie = qq.buildQqCookie(refreshed);
    const profile = await qq.loginProfile(cookie).catch(() => current.profile);
    const bundle: CredentialBundle = { platform, cookie, profile, raw: refreshed };
    await saveServerCredential(userId, bundle);
    return { cookie, raw: refreshed, profile };
  })().finally(() => refreshing.delete(lockKey));

  refreshing.set(lockKey, task);
  return task;
}

/* --------------------------- 统一解析入口 --------------------------- */

/**
 * 解析本次请求应使用的平台凭据：只看服务端保存的那一份。
 */
export async function resolveCredential(
  platform: Platform,
  userId?: string,
): Promise<ResolvedCredential | null> {
  if (!userId) return null;

  const bundle = await loadServerBundle(userId, platform);
  if (!bundle) return null;

  if (platform === 'qq' && qqCredentialExpired(bundle.raw)) {
    try {
      const refreshed = await refreshServerCredential(userId, platform);
      if (refreshed) {
        return { platform, cookie: refreshed.cookie, profile: refreshed.profile };
      }
    } catch {
      // 刷新失败时退回旧凭据，让上游自己决定是否鉴权失败。
    }
  }

  return { platform, cookie: bundle.cookie, profile: bundle.profile };
}

/**
 * 取某个用户**存在服务器上**的凭据，完全不看请求头。
 *
 * 会员共享靠它：受方要用供方的会员，就意味着服务端必须能自己拿供方的凭据去换地址。
 * 凭据现在只保存在服务端，只要能取到那一行就一定拿得到。
 */
export async function loadStoredCookie(userId: string, platform: Platform): Promise<string | null> {
  const bundle = await loadServerBundle(userId, platform);
  if (!bundle) return null;

  if (platform === 'qq' && qqCredentialExpired(bundle.raw)) {
    try {
      const refreshed = await refreshServerCredential(userId, platform);
      if (refreshed) return refreshed.cookie;
    } catch {
      // 刷新失败就用旧凭据，上游自己会决定要不要拒。
    }
  }
  return bundle.cookie;
}

/** 便捷方法：只取 Cookie 字符串或 null。 */
export async function resolveCookie(
  platform: Platform,
  userId?: string,
): Promise<string | null> {
  const resolved = await resolveCredential(platform, userId);
  return resolved?.cookie ?? null;
}
