<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  ADMIN_TABS,
  adminPath,
  adminTabFromPath,
  type AdminTab,
} from '@/admin/tabs';
import { authApi } from '@/api';
import { ApiError } from '@/api/client';
import type { SakuraUser } from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import ConfirmHost from '@/components/ConfirmHost.vue';
import ToastHost from '@/components/ToastHost.vue';
import DevicesPage from '@/admin/pages/DevicesPage.vue';
import OverviewPage from '@/admin/pages/OverviewPage.vue';
import SessionsPage from '@/admin/pages/SessionsPage.vue';
import SharesPage from '@/admin/pages/SharesPage.vue';
import UsersPage from '@/admin/pages/UsersPage.vue';

/**
 * 独立管理后台入口。
 *
 * 与主应用完全分开：没有侧边栏、播放器、房间与路由；只做三件事：
 *   1. 确认登录态（/api/auth/me）；
 *   2. 未登录时提供登录卡片；
 *   3. 确认 role === 'admin' 后渲染管理界面。
 * 所有 /api/admin/* 接口在网关侧还有一层 requireAdmin，前端这层只是体验拦截。
 */
const user = ref<SakuraUser | null>(null);
/** 首屏按地址决定页签：/admin/users 直接落在用户管理。 */
const activeTab = ref<AdminTab>(adminTabFromPath(window.location.pathname));
/** 手机端抽屉：与桌面端同一套侧边栏，只是通过三条杠打开。 */
const drawerOpen = ref(false);
const checking = ref(true);
/** 普通用户误入后正在跳回主站：用来盖住登录卡片，避免跳转前闪现。 */
const redirecting = ref(false);
const loginName = ref('');
const loginPassword = ref('');
const loggingIn = ref(false);
const error = ref('');

/** 普通用户误入管理后台：不渲染任何管理内容，直接送回主站。 */
function redirectNonAdmin(next: SakuraUser | null): boolean {
  if (next && next.role !== 'admin') {
    // 先挂上占位再导航：导航不是同步完成的，否则会闪一下登录卡片。
    redirecting.value = true;
    window.location.replace('/');
    return true;
  }
  return false;
}

async function check(): Promise<void> {
  checking.value = true;
  error.value = '';
  try {
    const result = await authApi.me();
    if (redirectNonAdmin(result.user)) return;
    user.value = result.user;
  } catch {
    // 未登录或会话失效：交给登录卡片，不把 401 当成页面错误。
    user.value = null;
  } finally {
    checking.value = false;
  }
}

/** 管理员在管理页里改了自己的昵称：只刷新账号信息，不整页回到「确认登录」。 */
async function refreshUser(): Promise<void> {
  try {
    const result = await authApi.me();
    // 自己在别处被降级成普通用户时，同样不能继续留在管理界面。
    if (redirectNonAdmin(result.user)) return;
    user.value = result.user;
  } catch {
    // 刷新失败就保留旧信息，不影响当前操作。
  }
}

async function login(): Promise<void> {
  const username = loginName.value.trim();
  if (!username || !loginPassword.value) {
    error.value = '请输入用户名与密码';
    return;
  }
  loggingIn.value = true;
  error.value = '';
  try {
    const result = await authApi.login(username, loginPassword.value);
    // 普通用户登录成功后同样不留在后台，直接带着登录态回主站。
    if (redirectNonAdmin(result.user)) return;
    user.value = result.user;
    loginPassword.value = '';
  } catch (cause) {
    error.value = cause instanceof ApiError ? cause.message : '登录失败，请稍后重试';
  } finally {
    loggingIn.value = false;
  }
}

const displayName = computed(() => user.value?.nickname || user.value?.username || '');
const initial = computed(() => displayName.value.trim().slice(0, 1).toUpperCase() || 'S');

async function logout(): Promise<void> {
  drawerOpen.value = false;
  await authApi.logout().catch(() => undefined);
  user.value = null;
  loginName.value = '';
  loginPassword.value = '';
  error.value = '';
}

function pickTab(key: AdminTab): void {
  activeTab.value = key;
  drawerOpen.value = false;
  // 地址栏同步成 /admin/users、/admin/shares，刷新和分享都能落回同一页。
  const next = adminPath(key);
  if (window.location.pathname !== next) {
    window.history.pushState({ tab: key }, '', next);
  }
}

/** 浏览器前进/后退：按地址切页签。 */
function onPopState(): void {
  activeTab.value = adminTabFromPath(window.location.pathname);
  drawerOpen.value = false;
}

/** 从手机宽度拉回桌面宽度时，抽屉状态必须收掉，否则遮罩会挡住整页。 */
function onResize(): void {
  if (window.innerWidth > 900) drawerOpen.value = false;
}

onMounted(() => {
  // 从 /admin.html 进来时把地址规范成 /admin，后续页签才能在同一路径下展开。
  window.history.replaceState({ tab: activeTab.value }, '', adminPath(activeTab.value));
  void check();
  window.addEventListener('resize', onResize);
  window.addEventListener('popstate', onPopState);
});

onUnmounted(() => {
  window.removeEventListener('resize', onResize);
  window.removeEventListener('popstate', onPopState);
});
</script>

<template>
  <!-- 手机端专用顶栏：左侧三条杠打开抽屉，右侧是登录态。桌面端隐藏。 -->
  <header class="admin-mobile-bar">
    <button
      class="admin-menu-btn"
      type="button"
      aria-label="打开菜单"
      @click="drawerOpen = true"
    >
      <AppIcon name="list" :size="20" />
    </button>
    <div class="admin-mobile-title">
      <strong>Sakura Music</strong>
      <small>管理后台</small>
    </div>
    <div v-if="user" class="admin-mobile-user">
      <span class="admin-avatar admin-avatar-sm">{{ initial }}</span>
      <span class="admin-mobile-name">{{ displayName }}</span>
    </div>
  </header>

  <div class="admin-layout">
    <div v-if="drawerOpen" class="admin-drawer-mask" @click="drawerOpen = false" />

    <aside class="admin-sidebar" :class="{ 'is-open': drawerOpen }">
      <div class="admin-brand">
        <img class="admin-mark" src="/logo.png" alt="Sakura Music" />
        <div>
          <strong>Sakura Music</strong>
          <small>管理后台</small>
        </div>
        <button
          class="admin-drawer-close"
          type="button"
          aria-label="关闭菜单"
          @click="drawerOpen = false"
        >
          <AppIcon name="close" :size="16" />
        </button>
      </div>

      <nav v-if="user?.role === 'admin'" class="admin-nav">
        <button
          v-for="item in ADMIN_TABS"
          :key="item.key"
          type="button"
          class="admin-nav-item"
          :class="{ 'is-active': activeTab === item.key }"
          @click="pickTab(item.key)"
        >
          <AppIcon :name="item.icon" :size="15" />
          {{ item.label }}
        </button>
      </nav>

      <div class="admin-side-spacer" />

      <div v-if="user" class="admin-side-user">
        <span class="admin-avatar">{{ initial }}</span>
        <div class="admin-side-user-copy">
          <strong>{{ displayName }}</strong>
          <small>{{ user.role === 'admin' ? '管理员' : user.role }}</small>
        </div>
      </div>

      <div class="admin-side-actions">
        <a class="btn btn-ghost" href="/">返回主站</a>
        <button v-if="user" type="button" class="btn btn-ghost" @click="logout">退出登录</button>
      </div>
    </aside>

    <main class="admin-main">
      <div v-if="redirecting" class="admin-center muted">正在返回主站…</div>

      <div v-else-if="checking" class="admin-center muted">正在确认登录状态…</div>

      <form v-else-if="!user" class="admin-login" @submit.prevent="login">
        <div class="admin-login-head">
          <h1>管理员登录</h1>
          <p class="muted">管理后台与主站共用 Sakura Music 账号，仅允许管理员进入。</p>
        </div>
        <label class="admin-field">
          <span>用户名</span>
          <input
            v-model="loginName"
            class="input"
            autocomplete="username"
            placeholder="管理员用户名"
          />
        </label>
        <label class="admin-field">
          <span>密码</span>
          <input
            v-model="loginPassword"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="密码"
          />
        </label>
        <p v-if="error" class="admin-error">{{ error }}</p>
        <button class="btn btn-primary" type="submit" :disabled="loggingIn">
          {{ loggingIn ? '登录中…' : '登录' }}
        </button>
      </form>

      <!-- 普通用户不展示管理界面：check()/login() 会直接跳回主站，这里只是跳转前的占位。 -->
      <KeepAlive v-else-if="user.role === 'admin'">
        <OverviewPage v-if="activeTab === 'overview'" />
        <UsersPage
          v-else-if="activeTab === 'users'"
          :current-user-id="user.id"
          @profile-updated="refreshUser"
        />
        <DevicesPage v-else-if="activeTab === 'devices'" />
        <SessionsPage
          v-else-if="activeTab === 'sessions'"
          :current-user-id="user.id"
        />
        <SharesPage v-else />
      </KeepAlive>

      <div v-else class="admin-center muted">正在返回主站…</div>
    </main>
  </div>

  <ConfirmHost />
  <ToastHost />
</template>
