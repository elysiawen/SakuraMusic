/**
 * 会员共享（账号级）。
 *
 * 与「一起听」房间里的共享是**两件事**：
 * - 房间共享只在双人房里、只在这一次房间里有效，房间散了就没了（见 `services/rooms.ts`）；
 * - 这里是**持久授权**：供方生成一个一次性分享码给某个 Sakura Music 用户，
 *   对方领取后长期有效，直到任一方手动撤销。
 *
 * 共享的只是**取流权限**：受方播放时网关用供方保存在服务端的凭据去换地址，
 * 供方的 cookie 全程不出网关（见 `routes/music.ts`）。凭据统一加密保存在服务端，
 * 所以未绑定或未在服务端保存凭据时，共享直接返回 `credential_not_on_server`。
 */
import { createHash, randomInt } from 'node:crypto';
import { getPool, one, query, execute } from '../db';
import { badRequest, conflict, notFound } from '../lib/errors';
import { PLATFORM_LABEL, isPlatform, type Platform } from '../upstream/types';
import { hasServerCredential } from './credentials';

/** 分享码长度与字符集：去掉 0/O、1/I/L，口头或手抄都不容易错。 */
const CODE_LENGTH = 10;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** 邀请码有效期：7 天。过期的码在列表里就不再出现。 */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface VipShareUser {
  userId: string;
  username: string;
  nickname: string;
  avatar: string | null;
}

export interface VipShareInviteView {
  id: string;
  platform: Platform;
  createdAt: string;
  expiresAt: string;
}

/** 一条生效中的授权：`user` 是「对端」—— outgoing 里是受方，incoming 里是供方。 */
export interface VipShareGrantView {
  id: string;
  platform: Platform;
  user: VipShareUser;
  createdAt: string;
}

export interface VipShareOverview {
  /** 我生成、还没被领取且没过期的分享码。 */
  invites: VipShareInviteView[];
  /** 我借给别人的（按领取时间倒序）。 */
  outgoing: VipShareGrantView[];
  /** 别人借给我的（按领取时间倒序）。 */
  incoming: VipShareGrantView[];
}

export interface ActiveVipGrant {
  shareId: string;
  ownerUserId: string;
  ownerName: string;
}

function normalizeCode(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]/g, '');
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function generateCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

function assertPlatform(value: unknown): Platform {
  if (!isPlatform(value)) throw badRequest('不支持的平台标识', 'invalid_platform');
  return value;
}

function toIso(value: Date | string): string {
  return new Date(value).toISOString();
}

function userOf(row: {
  user_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
}): VipShareUser {
  return {
    userId: String(row.user_id),
    username: row.username,
    nickname: row.nickname,
    avatar: row.avatar ?? null,
  };
}

function grantOf(row: {
  id: string;
  platform: string;
  created_at: Date | string;
  user_id: string;
  username: string;
  nickname: string;
  avatar: string | null;
}): VipShareGrantView {
  return {
    id: String(row.id),
    platform: row.platform as Platform,
    user: userOf(row),
    createdAt: toIso(row.created_at),
  };
}

/**
 * 生成一个分享码。
 *
 * 只有在服务端保存了凭据的平台才能分享：凭据统一加密保存在服务端，
 * 网关才能用它替受方取流；未绑定或未在服务端保存凭据时返回 `credential_not_on_server`。
 */
export async function createInvite(
  ownerUserId: string,
  platformRaw: unknown,
): Promise<{ invite: VipShareInviteView; code: string }> {
  const platform = assertPlatform(platformRaw);
  if (!(await hasServerCredential(ownerUserId, platform))) {
    throw badRequest(
      `尚未绑定${PLATFORM_LABEL[platform]}账号，无法分享会员（请先在账户中心绑定）`,
      'credential_not_on_server',
    );
  }

  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = generateCode();
    try {
      const row = await one<{ id: string; created_at: Date; expires_at: Date }>(
        `insert into vip_share_invites (code_hash, owner_user_id, platform, expires_at)
         values ($1, $2, $3, $4)
         returning id, created_at, expires_at`,
        [hashCode(code), ownerUserId, platform, expiresAt],
      );
      if (!row) throw new Error('分享码写入失败');
      return {
        invite: {
          id: String(row.id),
          platform,
          createdAt: toIso(row.created_at),
          expiresAt: toIso(row.expires_at),
        },
        code,
      };
    } catch (error) {
      // 极小概率撞上已存在的码：换一个重试。
      if (isUniqueViolation(error)) continue;
      throw error;
    }
  }
  throw badRequest('分享码生成失败，请重试', 'vip_share_code_unavailable');
}

/** 账户中心用的总览：待领取的码、我借出的、我借来的。 */
export async function listAll(userId: string): Promise<VipShareOverview> {
  const inviteRows = await query<{
    id: string;
    platform: string;
    created_at: Date;
    expires_at: Date;
  }>(
    `select id, platform, created_at, expires_at
       from vip_share_invites
      where owner_user_id = $1 and claimed_at is null and expires_at > now()
      order by created_at desc`,
    [userId],
  );

  const outgoingRows = await query<{
    id: string;
    platform: string;
    created_at: Date;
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
    created_at: Date;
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

  return {
    invites: inviteRows.map((row) => ({
      id: String(row.id),
      platform: row.platform as Platform,
      createdAt: toIso(row.created_at),
      expiresAt: toIso(row.expires_at),
    })),
    outgoing: outgoingRows.map(grantOf),
    incoming: incomingRows.map(grantOf),
  };
}

/**
 * 领取分享码。
 *
 * 全程在一个事务里：先 `for update` 锁住邀请行（防止两个请求同时领同一个码），
 * 再建立授权、把码标记为已领。任何一步失败都整体回滚，不会出现「码用掉了但授权没建」。
 */
export async function claimInvite(
  codeRaw: unknown,
  granteeUserId: string,
): Promise<{ share: VipShareGrantView }> {
  const code = normalizeCode(codeRaw);
  if (code.length !== CODE_LENGTH) {
    throw badRequest('分享码格式不正确，请检查后重试', 'vip_share_code_invalid');
  }

  const client = await getPool().connect();
  try {
    await client.query('begin');
    const inviteResult = await client.query<{
      id: string;
      owner_user_id: string;
      platform: string;
      expires_at: Date;
      claimed_by: string | null;
      claimed_at: Date | null;
    }>(
      `select id, owner_user_id, platform, expires_at, claimed_by, claimed_at
         from vip_share_invites
        where code_hash = $1
        for update`,
      [hashCode(code)],
    );
    const invite = inviteResult.rows[0];
    if (!invite) throw notFound('分享码无效或已被使用', 'vip_share_invite_invalid');
    if (String(invite.owner_user_id) === granteeUserId) {
      throw badRequest('不能领取自己生成的分享码', 'vip_share_self');
    }
    // 被别人领走：这个码已经是一次性的废码。
    if (invite.claimed_by && String(invite.claimed_by) !== granteeUserId) {
      throw conflict('这个分享码已经被领取了', 'vip_share_invite_claimed');
    }
    /*
     * 以 `claimed_at` 为准判断「用没用过」，而不是只看 `claimed_by`：
     * 领取人注销账号后，`claimed_by` 会被外键置空，但 `claimed_at` 还在 ——
     * 那个码必须继续算作已用，不能重新出现在待领取列表里、更不能被重新领取。
     */
    const used = invite.claimed_at !== null;
    if (new Date(invite.expires_at).getTime() <= Date.now()) {
      throw badRequest('分享码已过期，请让 TA 重新生成', 'vip_share_invite_expired');
    }
    const platform = assertPlatform(invite.platform);

    /*
     * 锁住供方的凭据行，和「解绑」串行化：
     *  - 解绑先删了凭据 → 这里查到 0 行，直接拒绝领取；
     *  - 这里先锁住 → 解绑的 DELETE 会等本事务提交，随后再把刚建立的授权一并删掉。
     * 少了这一步，「解绑」与「领取」并发时会留下一条指向空凭据的授权
     * （之后重新绑定别的账号时还会悄悄复活）。
     */
    const credential = await client.query(
      'select 1 from credentials where user_id = $1 and platform = $2 for share',
      [invite.owner_user_id, platform],
    );
    if (credential.rowCount === 0) {
      throw badRequest(
        'TA 的凭据已经不在服务器上了，请让 TA 重新分享',
        'credential_not_on_server',
      );
    }

    const existing = await client.query<{ id: string; owner_user_id: string }>(
      'select id, owner_user_id from vip_shares where grantee_user_id = $1 and platform = $2',
      [granteeUserId, platform],
    );
    let shareId: string;
    if (existing.rows[0]) {
      if (String(existing.rows[0].owner_user_id) !== String(invite.owner_user_id)) {
        throw conflict(
          '你已经在使用该平台的其他会员共享，请先在账户中心停用后再领取',
          'vip_share_exists',
        );
      }
      // 同一个码重复提交（网络重试 / 连点）：幂等返回已建立的那条。
      shareId = String(existing.rows[0].id);
    } else {
      /*
       * 码用过一次就作废 —— 即使当初领取的就是自己。
       * 否则供方撤销授权之后，受方只要留着重放这个旧邀请链接，就能在**没有新同意**的情况下
       * 重新建立共享。想恢复必须由供方重新生成一个码。
       */
      if (used) {
        throw conflict('这个分享码已经被领取过了，请让 TA 重新生成', 'vip_share_invite_claimed');
      }
      try {
        const inserted = await client.query<{ id: string }>(
          `insert into vip_shares (owner_user_id, grantee_user_id, platform)
           values ($1, $2, $3)
           returning id`,
          [invite.owner_user_id, granteeUserId, platform],
        );
        shareId = String(inserted.rows[0].id);
      } catch (error) {
        // 并发领取：唯一索引挡住了第二次插入，转成可读的冲突提示。
        if (isUniqueViolation(error)) {
          throw conflict(
            '你已经在使用该平台的会员共享，请先在账户中心停用后再领取',
            'vip_share_exists',
          );
        }
        throw error;
      }
    }

    await client.query(
      'update vip_share_invites set claimed_by = $2, claimed_at = now() where id = $1',
      [invite.id, granteeUserId],
    );

    const shareRow = await client.query<{
      id: string;
      platform: string;
      created_at: Date;
      user_id: string;
      username: string;
      nickname: string;
      avatar: string | null;
    }>(
      `select s.id, s.platform, s.created_at, u.id as user_id, u.username, u.nickname, u.avatar
         from vip_shares s
         join users u on u.id = s.owner_user_id
        where s.id = $1`,
      [shareId],
    );

    // 校验放在 commit 之前：事务里自己插入的行当然查得到，出错就整体回滚，
    // 不要出现「已经提交、却因为后面取不到行而报失败」的半成功状态。
    const row = shareRow.rows[0];
    if (!row) throw notFound('共享不存在或已停用', 'vip_share_not_found');
    await client.query('commit');
    return { share: grantOf(row) };
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** 供方撤销一个还没被领取的分享码。 */
export async function cancelInvite(ownerUserId: string, inviteIdRaw: string): Promise<void> {
  const inviteId = String(inviteIdRaw ?? '').trim();
  if (!/^\d+$/.test(inviteId)) throw badRequest('分享码标识不合法', 'invalid_invite_id');
  const affected = await execute(
    'delete from vip_share_invites where id = $1 and owner_user_id = $2 and claimed_at is null',
    [inviteId, ownerUserId],
  );
  if (affected === 0) throw notFound('分享码不存在或已被领取', 'vip_share_invite_not_found');
}

/** 停用一条授权。供方与受方都能停 —— 撤销共享不需要对方同意。 */
export async function revokeShare(userId: string, shareIdRaw: string): Promise<void> {
  const shareId = String(shareIdRaw ?? '').trim();
  if (!/^\d+$/.test(shareId)) throw badRequest('共享标识不合法', 'invalid_share_id');
  const affected = await execute(
    'delete from vip_shares where id = $1 and (owner_user_id = $2 or grantee_user_id = $2)',
    [shareId, userId],
  );
  if (affected === 0) throw notFound('共享不存在或已停用', 'vip_share_not_found');
}

/**
 * 供方解绑某个平台的凭据时，一并收回该平台的共享。
 *
 * 解绑意味着「这个平台账号不再交给 Sakura 使用」：继续留着授权不但借不到流
 * （`loadStoredCookie` 拿不到 cookie，会自动回退），更像一条永远不会生效的假共享；
 * 更麻烦的是之后重新绑一个别的账号时，旧授权会**悄悄复活**并指向新账号。
 * 所以解绑即撤销，未领取的邀请码也一并作废。
 */
export async function revokePlatformShares(
  ownerUserId: string,
  platform: Platform,
): Promise<void> {
  await execute('delete from vip_shares where owner_user_id = $1 and platform = $2', [
    ownerUserId,
    platform,
  ]);
  // 已用过的码只是历史记录，不参与后续领取；清掉还没被领的即可。
  await execute(
    'delete from vip_share_invites where owner_user_id = $1 and platform = $2 and claimed_at is null',
    [ownerUserId, platform],
  );
}

/** 查受方在某平台上有没有可用的授权（播放解析时用）。 */
export async function findActiveGrant(
  granteeUserId: string,
  platform: Platform,
): Promise<ActiveVipGrant | null> {
  const row = await one<{
    id: string;
    owner_user_id: string;
    username: string;
    nickname: string;
  }>(
    `select s.id, s.owner_user_id, u.username, u.nickname
       from vip_shares s
       join users u on u.id = s.owner_user_id
      where s.grantee_user_id = $1 and s.platform = $2`,
    [granteeUserId, platform],
  );
  if (!row) return null;
  return {
    shareId: String(row.id),
    ownerUserId: String(row.owner_user_id),
    ownerName: row.nickname || row.username,
  };
}
