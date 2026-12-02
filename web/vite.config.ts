import { fileURLToPath, URL } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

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
     * 监听所有网卡，手机/平板可以直接开 http://<内网IP>:5173。
     *
     * 只把 dev server 暴露出去，网关仍只听 127.0.0.1：页面请求的是同源的 /api，
     * 由这里的 proxy 在宿主机内部转发到网关。因此不必改网关的 HOST / WEB_ORIGIN，
     * 也不会引入跨域、预检和 Cookie SameSite 这些问题。
     */
    host: true,
    // 开发环境把 /api 代理到网关，前后端同源，避免额外的跨域与 Cookie 配置。
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
});
