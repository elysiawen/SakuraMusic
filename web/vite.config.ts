import { networkInterfaces } from 'node:os';
import { fileURLToPath, URL } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

/**
 * 只挑一个局域网地址监听。
 *
 * 以前是 `host: true`，会让 dev server 直接挂在公网网卡上；外网扫描器随便连一下
 * HMR 的 WebSocket 并发个非法帧，Vite 的 ws 没有兜住异常，整个 dev 进程就退出了。
 * 这里优先选私有网段，找不到就退回本机，不再监听公网。
 * 需要临时换地址时用环境变量 `VITE_DEV_HOST` 覆盖。
 */
function devHost(): string {
  const isPrivate = (ip: string) =>
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  // Docker / WSL / 虚拟机网卡也会给私有地址。优先排除，免得手机连到一个不可达的地址。
  const isVirtual = (name: string) =>
    /docker|veth|vmware|virtualbox|wsl|hyper-v|vethernet|utun|tailscale|zerotier/i.test(name);

  const candidates: { name: string; address: string }[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivate(entry.address)) {
        candidates.push({ name, address: entry.address });
      }
    }
  }

  const real = candidates.filter((item) => !isVirtual(item.name));
  const pool = real.length > 0 ? real : candidates;
  // 家用 / 办公网段优先，172.16/12 放最后（Docker 默认就在这一段）。
  const score = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
  pool.sort((a, b) => score(a.address) - score(b.address));
  return pool[0]?.address ?? '127.0.0.1';
}

export default defineConfig({
  plugins: [
    vue(),
    {
      /*
       * 管理后台使用 /admin、/admin/users、/admin/shares 这样的路径。
       * 开发环境没有 Nginx，这里把 /admin* 统一改写到独立入口 admin.html，
       * 刷新或直接粘贴地址时也能落在管理页而不是主应用。
       */
      name: 'sakura-admin-html-fallback',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url && /^\/admin(?:\/|\?|#|$)/.test(req.url)) {
            req.url = '/admin.html';
          }
          next();
        });
      },
    },
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      // 管理后台是独立入口：生产构建会多产出一个 dist/admin.html，不经过主应用路由。
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin.html', import.meta.url)),
      },
    },
  },
  server: {
    port: 5173,
    /*
     * 只监听局域网：手机/平板可以开 http://<内网IP>:5173，公网网卡不对外。
     *
     * 网关仍只听 127.0.0.1：页面请求的是同源的 /api，由这里的 proxy 在宿主机内部
     * 转发到网关。因此不必改网关的 HOST / WEB_ORIGIN，也不会引入跨域、预检和
     * Cookie SameSite 这些问题。
     */
    host: process.env.VITE_DEV_HOST || devHost(),
    // 开发环境把 /api 代理到网关，前后端同源，避免额外的跨域与 Cookie 配置。
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
});
