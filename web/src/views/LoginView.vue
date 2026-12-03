<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import QRCode from 'qrcode';
import { authApi } from '@/api';
import { ApiError } from '@/api/client';
import AppIcon from '@/components/AppIcon.vue';
import SakuraPetals from '@/components/SakuraPetals.vue';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from '@/stores/auth';
import { useThemeStore } from '@/stores/theme';

const router = useRouter();
const route = useRoute();
const auth = useAuthStore();
const theme = useThemeStore();
const toast = useToast();

const mode = ref<'login' | 'register' | 'qr'>('login');
const username = ref('');
const password = ref('');
const confirm = ref('');
const submitting = ref(false);

const submitLabel = computed(() => (mode.value === 'login' ? '登录' : '注册并进入'));

/* ------------------------------ 扫码登录 ------------------------------ */

type QrPhase = 'idle' | 'loading' | 'pending' | 'scanned' | 'confirmed' | 'expired' | 'cancelled' | 'error';

const qrPhase = ref<QrPhase>('idle');
const qrImage = ref('');
const qrScanner = ref<{ username: string; nickname: string; avatar: string | null } | null>(null);
const qrError = ref('');
let qrToken = '';
let qrTimer: ReturnType<typeof setTimeout> | null = null;

function clearQrTimer(): void {
  if (qrTimer !== null) {
    clearTimeout(qrTimer);
    qrTimer = null;
  }
}

/** 取消当前二维码（切换页签 / 关闭页面 / 手动刷新）。 */
function stopQr(): void {
  clearQrTimer();
  const token = qrToken;
  qrToken = '';
  if (token) void authApi.qrCancel(token).catch(() => undefined);
}

async function startQr(): Promise<void> {
  stopQr();
  qrPhase.value = 'loading';
  qrError.value = '';
  qrScanner.value = null;
  try {
    const result = await authApi.qrCreate();
    qrToken = result.token;
    // 二维码必须白底深码，深色主题下也不跟随主题换色，否则手机扫不出来。
    qrImage.value = await QRCode.toDataURL(result.payload, {
      width: 280,
      margin: 1,
      color: { dark: '#1b1f2a', light: '#ffffff' },
    });
    qrPhase.value = 'pending';
    scheduleQrPoll();
  } catch (error) {
    qrPhase.value = 'error';
    qrError.value = error instanceof Error ? error.message : '二维码生成失败';
  }
}

function scheduleQrPoll(): void {
  clearQrTimer();
  qrTimer = setTimeout(pollQr, 1400);
}

async function pollQr(): Promise<void> {
  qrTimer = null;
  if (!qrToken) return;
  const token = qrToken;
  try {
    const state = await authApi.qrStatus(token);
    // 轮询期间用户可能刷新或切走了，旧响应直接丢掉。
    if (qrToken !== token) return;

    if (state.status === 'pending') {
      qrPhase.value = 'pending';
    } else if (state.status === 'scanned') {
      qrPhase.value = 'scanned';
      qrScanner.value = state.user;
    } else if (state.status === 'confirmed') {
      qrPhase.value = 'confirmed';
      clearQrTimer();
      try {
        await auth.loginWithQr(token);
        qrToken = '';
        toast.success('扫码登录成功');
        const redirect =
          typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
            ? route.query.redirect
            : '/';
        await router.replace(redirect);
      } catch (error) {
        qrToken = '';
        qrPhase.value = 'expired';
        qrError.value = error instanceof Error ? error.message : '登录失败，请刷新二维码重试';
      }
      return;
    } else {
      qrPhase.value = state.status === 'cancelled' ? 'cancelled' : 'expired';
      clearQrTimer();
      qrToken = '';
      return;
    }
  } catch (error) {
    if (qrToken !== token) return;
    /*
     * 只有「二维码不存在 / 确实失效」才终止；网络抖动照常继续轮询，
     * 否则手机刚扫完、网络闪一下就把二维码判死。
     */
    if (error instanceof ApiError && (error.status === 404 || error.code.startsWith('qr_'))) {
      qrPhase.value = 'expired';
      qrError.value = error.message;
      qrToken = '';
      clearQrTimer();
      return;
    }
    qrError.value = error instanceof Error ? error.message : '网络波动，正在重试';
  }
  scheduleQrPoll();
}

function switchMode(next: 'login' | 'register' | 'qr'): void {
  if (mode.value === 'qr' && next !== 'qr') stopQr();
  mode.value = next;
  password.value = '';
  confirm.value = '';
  if (next === 'qr') void startQr();
}

onBeforeUnmount(stopQr);

async function submit(): Promise<void> {
  if (!username.value.trim() || !password.value) {
    toast.error('请填写用户名与密码');
    return;
  }
  if (mode.value === 'register' && password.value !== confirm.value) {
    toast.error('两次输入的密码不一致');
    return;
  }

  submitting.value = true;
  try {
    if (mode.value === 'login') {
      await auth.login(username.value.trim(), password.value);
      toast.success('登录成功，开始听歌吧');
    } else {
      await auth.register(username.value.trim(), password.value);
      toast.success('注册成功');
    }
    const redirect =
      typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
        ? route.query.redirect
        : '/';
    await router.replace(redirect);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '操作失败');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <SakuraPetals />
  <div class="login-page">
    <button class="icon-btn login-theme" type="button" @click="theme.toggle()">
      <AppIcon :name="theme.resolved === 'dark' ? 'sun' : 'moon'" :size="18" />
    </button>

    <div class="login-card glass">
      <div class="stack" style="align-items: center; gap: 10px; margin-bottom: 22px">
        <img
          class="brand-mark"
          src="/logo.png"
          alt="Sakura Music"
          style="width: 54px; height: 54px"
        />
        <!-- 固定品牌名：登录/注册的区分交给下面的页签与按钮文案 -->
        <h1 style="font-size: 22px">Sakura Music</h1>
      </div>

      <div v-if="mode !== 'register'" class="tabs">
        <button
          class="tab"
          :class="{ 'is-active': mode !== 'qr' }"
          type="button"
          @click="switchMode('login')"
        >
          登录
        </button>
        <button
          class="tab"
          :class="{ 'is-active': mode === 'qr' }"
          type="button"
          @click="switchMode('qr')"
        >
          扫码
        </button>
      </div>

      <form v-if="mode !== 'qr'" class="stack" style="gap: 12px" @submit.prevent="submit">
        <label class="stack" style="gap: 6px">
          <span class="field-label">用户名</span>
          <input
            v-model="username"
            class="input"
            autocomplete="username"
            placeholder="3-24 位字母、数字、下划线或短横线"
          />
        </label>

        <label class="stack" style="gap: 6px">
          <span class="field-label">密码</span>
          <input
            v-model="password"
            class="input"
            type="password"
            :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
            placeholder="至少 8 位"
          />
        </label>

        <label v-if="mode === 'register'" class="stack" style="gap: 6px">
          <span class="field-label">确认密码</span>
          <input
            v-model="confirm"
            class="input"
            type="password"
            autocomplete="new-password"
            placeholder="再输入一次"
          />
        </label>

        <button class="btn btn-primary" type="submit" style="margin-top: 6px; padding: 12px" :disabled="submitting">
          {{ submitting ? '处理中…' : submitLabel }}
        </button>

        <!-- 注册不占页签：从登录表单下方这条链接进入，注册页再切回登录。 -->
        <p class="auth-switch">
          <template v-if="mode === 'login'">
            还没有账号？
            <button type="button" @click="switchMode('register')">点击这里注册</button>
          </template>
          <template v-else>
            已经有账号？
            <button type="button" @click="switchMode('login')">直接登录</button>
          </template>
        </p>
      </form>

      <div v-else class="qr-login">
        <div class="qr-frame">
          <img v-if="qrImage" :src="qrImage" alt="扫码登录二维码" />
          <div v-if="qrPhase === 'loading'" class="qr-overlay">正在生成二维码…</div>
          <div v-else-if="qrPhase === 'scanned'" class="qr-overlay">
            <strong>已扫码</strong>
            <span>{{ qrScanner?.nickname || qrScanner?.username }} 请在手机上确认</span>
          </div>
          <div v-else-if="qrPhase === 'confirmed'" class="qr-overlay">
            <strong>正在登录…</strong>
          </div>
          <div
            v-else-if="qrPhase === 'expired' || qrPhase === 'cancelled' || qrPhase === 'error'"
            class="qr-overlay"
          >
            <strong>
              {{
                qrPhase === 'expired'
                  ? '二维码已过期'
                  : qrPhase === 'cancelled'
                    ? '二维码已取消'
                    : '二维码生成失败'
              }}
            </strong>
            <button
              class="btn btn-ghost"
              type="button"
              style="padding: 6px 12px; font-size: 12px"
              @click="startQr"
            >
              刷新二维码
            </button>
          </div>
        </div>
        <p class="qr-hint muted">
          打开 Sakura Music 手机端，进入「我的 → 扫一扫登录」<br />
          扫描上方二维码并确认
        </p>
        <p v-if="qrError && qrPhase !== 'expired'" class="qr-error">{{ qrError }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.login-page {
  display: grid;
  place-items: center;
  /* dvh：iOS 地址栏伸缩时 100vh 会把登录卡片顶出可视区。 */
  min-height: 100vh;
  min-height: 100dvh;
  padding: calc(24px + var(--safe-top)) 24px calc(24px + var(--safe-bottom));
  position: relative;
  z-index: 1;
}

.login-theme {
  position: fixed;
  top: calc(20px + var(--safe-top));
  right: calc(22px + var(--safe-right));
}

.login-card {
  width: min(400px, 100%);
  padding: 32px 28px 26px;
  animation: fade-in 0.5s ease both;
}

.tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  margin-bottom: 20px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
}

.tab {
  padding: 8px;
  border-radius: 999px;
  font-weight: 650;
  font-size: 13px;
  color: var(--text-soft);
  transition: all 0.2s ease;
}

.tab.is-active {
  color: #fff;
  background: linear-gradient(135deg, var(--brand-400), var(--brand-600));
  box-shadow: 0 10px 22px -14px var(--brand-500);
}

.field-label {
  font-size: 12px;
  font-weight: 650;
  color: var(--text-soft);
  padding-left: 4px;
}

.auth-switch {
  margin: 2px 0 0;
  font-size: 12.5px;
  color: var(--text-soft);
  text-align: center;
}

.auth-switch button {
  padding: 0;
  border: none;
  background: none;
  color: var(--brand-500);
  font-size: inherit;
  font-weight: 650;
  cursor: pointer;
}

.auth-switch button:hover {
  text-decoration: underline;
}

/* 扫码登录：二维码固定白底深码，不跟随深色主题。 */
.qr-login {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 2px 0 4px;
}

.qr-frame {
  position: relative;
  display: grid;
  place-items: center;
  width: 232px;
  height: 232px;
  padding: 10px;
  border-radius: 18px;
  background: #fff;
  box-shadow: 0 18px 40px -30px rgba(0, 0, 0, 0.55);
}

.qr-frame img {
  width: 100%;
  height: 100%;
  border-radius: 10px;
}

.qr-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 20px;
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.94);
  color: #2a2f3a;
  font-size: 13px;
  line-height: 1.6;
  text-align: center;
}

.qr-overlay strong {
  font-size: 15px;
}

.qr-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.7;
  text-align: center;
}

.qr-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
  text-align: center;
}
</style>
