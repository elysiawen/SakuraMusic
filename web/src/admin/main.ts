import { createApp } from 'vue';
import { setSessionExpiredHandler } from '@/api/client';
import AdminApp from './AdminApp.vue';
import '../styles/main.css';
import '../styles/themes.css';
import './admin.css';

/*
 * 独立管理页的会话过期处理：主应用那套「跳登录路由」不存在，
 * 直接重载本页，入口会重新调用 /api/auth/me 并回到登录卡片。
 */
setSessionExpiredHandler(() => {
  window.location.reload();
});

createApp(AdminApp).mount('#admin-app');
