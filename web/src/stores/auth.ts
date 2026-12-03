import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { authApi } from '@/api';
import { clearLocalCredentials } from '@/api/localVault';
import type { SakuraUser, UserStats } from '@/api/types';
import { useCredentialStore } from './credential';
import { usePlayerStore } from './player';

export const useAuthStore = defineStore('auth', () => {
  const user = ref<SakuraUser | null>(null);
  const stats = ref<UserStats | null>(null);
  const ready = ref(false);
  const loading = ref(false);

  const isAuthenticated = computed(() => user.value !== null);

  async function initialize(): Promise<void> {
    try {
      const result = await authApi.me();
      user.value = result.user;
      stats.value = result.stats;
    } catch {
      user.value = null;
      stats.value = null;
    } finally {
      ready.value = true;
    }
  }

  async function refreshSocialCounts(): Promise<void> {
    if (!user.value) return;
    try {
      const result = await authApi.me();
      stats.value = result.stats;
    } catch {
      // 忽略统计刷新失败。
    }
  }

  async function login(username: string, password: string): Promise<void> {
    loading.value = true;
    try {
      const result = await authApi.login(username, password);
      user.value = result.user;
      await refreshSocialCounts();
    } finally {
      loading.value = false;
    }
  }

  async function register(username: string, password: string, nickname?: string): Promise<void> {
    loading.value = true;
    try {
      const result = await authApi.register(username, password, nickname);
      user.value = result.user;
      await refreshSocialCounts();
    } finally {
      loading.value = false;
    }
  }

  /** 扫码登录：二维码已被手机确认，用 token 换取会话。 */
  async function loginWithQr(token: string): Promise<void> {
    loading.value = true;
    try {
      const result = await authApi.qrLogin(token);
      user.value = result.user;
      await refreshSocialCounts();
    } finally {
      loading.value = false;
    }
  }

  /**
   * 会话在服务端已失效（过期 / 被吊销）时的收尾：只清认证态。
   * 与 clearSession 不同，这里保留播放器队列和「仅本机」凭据——用户马上会重新登录，
   * 不该因为一次过期就丢掉队列和本地密钥。App.vue 会据此断开设备长连接。
   */
  function expireSession(): void {
    user.value = null;
    stats.value = null;
  }

  /**
   * 清空本地的登录态与相关残留（播放器、仅本机凭据）。
   * 退出登录与删除账户两条路径共用，避免两边各写一份、慢慢长歪。
   */
  async function clearSession(): Promise<void> {
    user.value = null;
    stats.value = null;

    /**
     * 播放器是页面级的（单例 HTMLAudioElement），不会随后端会话失效而销毁。
     * 不显式停掉的话，人已经跳到登录页了，歌还在响。
     */
    usePlayerStore().clearQueue();

    /**
     * 「仅本机」凭据也要销毁：它们是本地密钥，退出即清除，
     * 否则换账号登录时请求还会带上上一位用户的第三方凭据。
     */
    await clearLocalCredentials();
    const credentialStore = useCredentialStore();
    credentialStore.localItems = [];
    credentialStore.serverItems = [];
  }

  async function logout(): Promise<void> {
    await authApi.logout();
    await clearSession();
  }

  async function updateProfile(input: { nickname?: string; avatar?: string | null }): Promise<void> {
    const result = await authApi.updateProfile(input);
    user.value = result.user;
  }

  async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await authApi.changePassword(oldPassword, newPassword);
    // 服务端已吊销全部会话，本地同步清空登录态。
    user.value = null;
    stats.value = null;
  }

  /** 删除账户及全部数据。需验证密码；成功后本地清空登录态（与退出同一套收尾）。 */
  async function deleteAccount(password: string): Promise<void> {
    await authApi.deleteAccount(password);
    await clearSession();
  }

  return {
    user,
    stats,
    ready,
    loading,
    isAuthenticated,
    initialize,
    refreshSocialCounts,
    expireSession,
    login,
    register,
    loginWithQr,
    logout,
    updateProfile,
    changePassword,
    deleteAccount,
  };
});
