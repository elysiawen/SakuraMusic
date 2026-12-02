import type { FastifyInstance } from 'fastify';
import { requireUser } from '../services/users';
import {
  cancelInvite,
  claimInvite,
  createInvite,
  listAll,
  revokeShare,
} from '../services/vipShares';

/**
 * 会员共享（账号级）。
 *
 * 与「一起听」房间的共享互不相干：这里是一对一的持久授权，
 * 走分享码领取，撤销前后都不需要对方同意。房间相关的接口见 `routes/rooms.ts`。
 */
export async function registerVipShareRoutes(app: FastifyInstance): Promise<void> {
  /** 我的共享总览：待领取的码、我借出的、我借来的。 */
  app.get('/api/vip-shares', async (request) => {
    const user = await requireUser(request);
    return listAll(user.id);
  });

  /** 生成一次性分享码（默认 7 天过期）。只有凭据存在服务器上的平台可用。 */
  app.post<{ Body: { platform?: string } }>('/api/vip-shares/invites', async (request) => {
    const user = await requireUser(request);
    return createInvite(user.id, request.body?.platform);
  });

  /** 撤销一个还没被领取的分享码。 */
  app.delete<{ Params: { id: string } }>(
    '/api/vip-shares/invites/:id',
    async (request) => {
      const user = await requireUser(request);
      await cancelInvite(user.id, request.params.id);
      return { ok: true };
    },
  );

  /** 领取分享码，建立长期授权。 */
  app.post<{ Body: { code?: string } }>('/api/vip-shares/claim', async (request) => {
    const user = await requireUser(request);
    return claimInvite(request.body?.code, user.id);
  });

  /** 停用一条授权。供方与受方都可以调用。 */
  app.delete<{ Params: { id: string } }>('/api/vip-shares/:id', async (request) => {
    const user = await requireUser(request);
    await revokeShare(user.id, request.params.id);
    return { ok: true };
  });
}
