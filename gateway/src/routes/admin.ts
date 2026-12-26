import type { FastifyInstance } from 'fastify';
import { badRequest } from '../lib/errors';
import * as admin from '../services/admin';
import { DEVICE_KINDS } from '../services/connect';

/** 统一解析分页参数：page 最小 1，limit 落在 [1, 100]。 */
function parsePaging(
  rawPage: unknown,
  rawLimit: unknown,
  defaultLimit: number,
): { page: number; limit: number } {
  const pageNum = Math.floor(Number(rawPage ?? 1));
  const limitNum = Math.floor(Number(rawLimit ?? defaultLimit));
  const page = Number.isFinite(pageNum) && pageNum >= 1 ? pageNum : 1;
  const limit = Number.isFinite(limitNum) ? Math.min(100, Math.max(1, limitNum)) : defaultLimit;
  return { page, limit };
}

/** 过滤条件只接受 admin / user，空值表示不过滤。 */
function parseRoleFilter(raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value !== 'admin' && value !== 'user') {
    throw badRequest('role 只支持 admin 或 user', 'invalid_role');
  }
  return value;
}

/** 过滤条件只接受 active / disabled，空值表示不过滤。 */
function parseStatusFilter(raw: unknown): 'active' | 'disabled' | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value !== 'active' && value !== 'disabled') {
    throw badRequest('status 只支持 active 或 disabled', 'invalid_status');
  }
  return value;
}

/** 会话筛选只接受 active / expired，空值表示不过滤。 */
function parseSessionStatusFilter(raw: unknown): 'active' | 'expired' | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value !== 'active' && value !== 'expired') {
    throw badRequest('status 只支持 active 或 expired', 'invalid_status');
  }
  return value;
}

/** 设备形态筛选：web / android / windows / macos / linux。 */
function parseDeviceKindFilter(raw: unknown): admin.AdminDeviceKindFilter | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if (!(DEVICE_KINDS as readonly string[]).includes(value)) {
    throw badRequest('kind 只支持 web、android、windows、macos 或 linux', 'invalid_kind');
  }
  return value as admin.AdminDeviceKindFilter;
}

function optionalText(raw: unknown): string | null {
  const value = String(raw ?? '').trim();
  return value ? value : null;
}

/**
 * 管理后台接口（`/api/admin/*`）。
 *
 * 每个接口都先过 `requireAdmin`：未登录 401，非管理员 403。
 * 普通用户数据里不会出现禁用态，这些字段只在这里的管理员 DTO 中出现。
 */
export async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
  /** 数据看板：用户、会话、播放、凭据、共享与一起听的汇总。 */
  app.get('/api/admin/overview', async (request) => {
    await admin.requireAdmin(request);
    return admin.overview();
  });

  /** 用户列表：按用户名/昵称搜索，可按角色、启用状态筛选。 */
  app.get<{
    Querystring: {
      query?: string;
      role?: string;
      status?: string;
      page?: string;
      limit?: string;
    };
  }>('/api/admin/users', async (request) => {
    await admin.requireAdmin(request);
    const { page, limit } = parsePaging(request.query.page, request.query.limit, 20);
    return admin.listUsers({
      query: String(request.query.query ?? '').trim(),
      role: parseRoleFilter(request.query.role),
      status: parseStatusFilter(request.query.status),
      page,
      limit,
    });
  });

  /** 用户详情：基础信息、凭据元信息、共享关系与最近播放。 */
  app.get<{ Params: { id: string } }>('/api/admin/users/:id', async (request) => {
    await admin.requireAdmin(request);
    return admin.getUserDetail(request.params.id);
  });

  /** 修改角色 / 启用状态。禁用会强制下线并撤销其共享。 */
  app.patch<{
    Params: { id: string };
    Body: { nickname?: unknown; role?: unknown; disabled?: unknown };
  }>(
    '/api/admin/users/:id',
    async (request) => {
      const actor = await admin.requireAdmin(request);
      await admin.updateUser(actor.id, request.params.id, request.body ?? {});
      return { ok: true };
    },
  );

  /** 管理员重置用户密码（改完即踢掉该用户所有会话）。 */
  app.post<{ Params: { id: string }; Body: { password?: unknown } }>(
    '/api/admin/users/:id/password',
    async (request) => {
      await admin.requireAdmin(request);
      await admin.resetPassword(request.params.id, request.body?.password);
      return { ok: true };
    },
  );

  /** 删除用户（依赖外键级联清理其全部数据）。 */
  app.delete<{ Params: { id: string } }>('/api/admin/users/:id', async (request) => {
    const actor = await admin.requireAdmin(request);
    await admin.deleteUser(actor.id, request.params.id);
    return { ok: true };
  });

  /** 全站登录会话：按用户名/昵称搜索，可按有效/过期筛选。 */
  app.get<{
    Querystring: { query?: string; status?: string; page?: string; limit?: string };
  }>('/api/admin/sessions', async (request) => {
    await admin.requireAdmin(request);
    const { page, limit } = parsePaging(request.query.page, request.query.limit, 30);
    return admin.listSessions({
      query: String(request.query.query ?? '').trim(),
      status: parseSessionStatusFilter(request.query.status),
      page,
      limit,
    });
  });

  /** 强制下线任意一条会话（删除后下一次请求 401）。 */
  app.delete<{ Params: { id: string } }>('/api/admin/sessions/:id', async (request) => {
    await admin.requireAdmin(request);
    await admin.revokeSession(request.params.id);
    return { ok: true };
  });

  /** 全站在线设备：内存里的 SSE 连接快照，补上用户名/昵称。 */
  app.get<{
    Querystring: { query?: string; kind?: string; page?: string; limit?: string };
  }>('/api/admin/devices', async (request) => {
    await admin.requireAdmin(request);
    const { page, limit } = parsePaging(request.query.page, request.query.limit, 30);
    return admin.listDevices({
      query: String(request.query.query ?? '').trim(),
      kind: parseDeviceKindFilter(request.query.kind),
      page,
      limit,
    });
  });

  /**
   * 强制断开一台在线设备。
   *
   * 用 POST body 而不是路径参数：deviceId 是客户端上报的，允许任意字符，
   * 塞进 URL 路径会被 `/`、`%` 这类字符破坏。
   */
  app.post<{ Body: { userId?: unknown; deviceId?: unknown } }>(
    '/api/admin/devices/kick',
    async (request) => {
      await admin.requireAdmin(request);
      admin.kickDevice(String(request.body?.userId ?? ''), String(request.body?.deviceId ?? ''));
      return { ok: true };
    },
  );

  /** 全站凭据列表：仅元信息，不返回任何加密字段。 */
  app.get<{
    Querystring: { platform?: string; status?: string; page?: string; limit?: string };
  }>('/api/admin/credentials', async (request) => {
    await admin.requireAdmin(request);
    const { page, limit } = parsePaging(request.query.page, request.query.limit, 50);
    return admin.listCredentials({
      platform: optionalText(request.query.platform),
      status: optionalText(request.query.status),
      page,
      limit,
    });
  });

  /** 全站共享与未领取邀请码。 */
  app.get('/api/admin/vip-shares', async (request) => {
    await admin.requireAdmin(request);
    return admin.listVipShares();
  });

  /** 删除任意一条共享。 */
  app.delete<{ Params: { id: string } }>('/api/admin/vip-shares/:id', async (request) => {
    await admin.requireAdmin(request);
    await admin.deleteVipShare(request.params.id);
    return { ok: true };
  });

  /** 作废一个未领取的邀请码。 */
  app.delete<{ Params: { id: string } }>(
    '/api/admin/vip-share-invites/:id',
    async (request) => {
      await admin.requireAdmin(request);
      await admin.deleteVipShareInvite(request.params.id);
      return { ok: true };
    },
  );
}
