import type { FastifyInstance } from 'fastify';
import { currentUser, requireUser, toPublicUser } from '../services/users';
import * as users from '../services/users';
import * as qr from '../services/qrLogin';

interface CredentialsBody {
  username?: string;
  password?: string;
  nickname?: string;
}

interface QrParams {
  token: string;
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: CredentialsBody }>(
    '/api/auth/register',
    // 注册按 IP 限流：10 分钟内最多 10 个，挡住批量注册。
    { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const user = await users.register(request, reply, {
        username: String(request.body?.username ?? ''),
        password: String(request.body?.password ?? ''),
        nickname: request.body?.nickname,
      });
      return { user };
    },
  );

  app.post<{ Body: CredentialsBody }>(
    '/api/auth/login',
    // 登录按 IP 限流：每分钟 20 次，配合恒时散列挡住撞库。
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await users.login(request, reply, {
        username: String(request.body?.username ?? ''),
        password: String(request.body?.password ?? ''),
      });
      return { user };
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    await users.logout(request, reply);
    return { ok: true };
  });

  /*
   * 扫码登录：网页 / 桌面端创建二维码并轮询，手机端扫码 + 确认。
   * 创建、查询、换取会话都不需要登录；scan / confirm 必须带着手机端自己的会话。
   */
  app.post(
    '/api/auth/qr',
    // 创建二维码不需要登录，按 IP 限流，避免被刷写出大量待扫码记录。
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request) => qr.createQrLogin(request),
  );

  app.get<{ Params: QrParams }>('/api/auth/qr/:token', async (request) =>
    qr.qrStatus(request.params.token),
  );

  app.post<{ Params: QrParams }>('/api/auth/qr/:token/scan', async (request) => {
    const user = await requireUser(request);
    return { device: await qr.scanQr(request.params.token, user) };
  });

  app.post<{ Params: QrParams }>('/api/auth/qr/:token/confirm', async (request) => {
    const user = await requireUser(request);
    await qr.confirmQr(request.params.token, user);
    return { ok: true };
  });

  app.post<{ Params: QrParams }>('/api/auth/qr/:token/login', async (request, reply) => {
    const user = await qr.consumeQr(request, reply, request.params.token);
    return { user };
  });

  app.delete<{ Params: QrParams }>('/api/auth/qr/:token', async (request) => {
    await qr.cancelQr(request.params.token);
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const user = await currentUser(request);
    if (!user) return { user: null, stats: null };
    return { user: toPublicUser(user), stats: await users.userStats(user.id) };
  });

  app.patch<{ Body: { nickname?: string; avatar?: string | null } }>('/api/auth/profile', async (request) => {
    const user = await requireUser(request);
    return { user: await users.updateProfile(user.id, request.body ?? {}) };
  });

  app.post<{ Body: { oldPassword?: string; newPassword?: string } }>('/api/auth/password', async (request, reply) => {
    const user = await requireUser(request);
    await users.changePassword(user.id, {
      oldPassword: String(request.body?.oldPassword ?? ''),
      newPassword: String(request.body?.newPassword ?? ''),
    });
    // 密码变更后所有会话失效，需要重新登录。
    reply.clearCookie('sakura_session', { path: '/' });
    return { ok: true };
  });

  /**
   * 删除账户。
   *
   * 会连用户的所有数据一起清掉（会话、凭据、歌单、收藏、历史、一起听记录），
   * 不可恢复。必须带着密码，服务端验证通过才删。
   */
  app.delete<{ Body: { password?: string } }>('/api/auth/account', async (request, reply) => {
    const user = await requireUser(request);
    await users.deleteAccount(user.id, String(request.body?.password ?? ''));
    reply.clearCookie('sakura_session', { path: '/' });
    return { ok: true };
  });
}
