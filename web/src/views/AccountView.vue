<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { credentialApi, vipShareApi } from '@/api';
import { roomApi, type TogetherOverview, type TogetherPartner } from '@/api/room';
import {
  PLATFORMS,
  PLATFORM_LABEL,
  type Platform,
  type VipShareGrant,
  type VipShareInvite,
  type VipShareMode,
  type VipShareOverview,
} from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import CoverArt from '@/components/CoverArt.vue';
import QrBindDialog from '@/components/QrBindDialog.vue';
import TogetherPartnerDialog from '@/components/TogetherPartnerDialog.vue';
import { useConfirm } from '@/composables/useConfirm';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from '@/stores/auth';
import { useCredentialStore } from '@/stores/credential';
import { usePlayerStore } from '@/stores/player';
import { avatarGradient, formatRelativeTime, formatTogetherDuration, formatVipLabel } from '@/utils/format';

/**
 * 账户中心：只放「身份」相关的内容——Sakura 账号资料、密码，
 * 以及第三方音乐账号的绑定与凭据管理。
 * 外观、音质这类播放偏好放在「设置」，两边互不干扰。
 */
const auth = useAuthStore();
const credentials = useCredentialStore();
const player = usePlayerStore();
const toast = useToast();
const confirm = useConfirm();

const bindPlatform = ref<Platform | null>(null);
const nickname = ref(auth.user?.nickname ?? '');
const avatarUrl = ref(auth.user?.avatar ?? '');
const savingProfile = ref(false);

const oldPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const savingPassword = ref(false);

const refreshing = ref<Platform | null>(null);
const statusMap = ref<Partial<Record<Platform, { bound: boolean; valid: boolean }>>>({});

const deletingAccount = ref(false);
/** 删除账户前要输入的密码，服务端据此验证身份。 */
const deletePassword = ref('');

// 账户中心不受「平台开关」影响：绑定是身份层面的，开关只管要不要用它搜索/推荐。
const platforms: Platform[] = PLATFORMS;

const modeOf = (platform: Platform) => credentials.modeByPlatform[platform] ?? null;
const profileOf = (platform: Platform) => credentials.profileOf(platform);

const stats = computed(() => auth.stats);
const boundCount = computed(() => platforms.filter((platform) => modeOf(platform)).length);
const localCount = computed(() => credentials.localItems.length);

/** 一起听总览：累计时长、一起听过的伙伴、次数。 */
const together = ref<TogetherOverview | null>(null);
const togetherLoading = ref(true);
const togetherError = ref('');

/** 点开的那位伙伴（null = 关着）。 */
const openPartnerId = ref<string | null>(null);
const openPartnerName = ref('');

function openPartner(partner: TogetherPartner): void {
  openPartnerId.value = partner.userId;
  openPartnerName.value = partner.nickname;
}

async function loadTogether(): Promise<void> {
  togetherLoading.value = true;
  togetherError.value = '';
  try {
    together.value = await roomApi.overview();
  } catch (error) {
    togetherError.value = error instanceof Error ? error.message : '一起听数据加载失败';
  } finally {
    togetherLoading.value = false;
  }
}

/* ------------------------------ 会员共享 ------------------------------ */

/** 账号级会员共享：我借出的、我借来的、还没被领取的分享码。 */
const vipShares = ref<VipShareOverview | null>(null);
const vipLoading = ref(true);
const vipError = ref('');
const creatingInvite = ref<Platform | null>(null);
/** 刚生成的分享码明文（服务端只存哈希，明文只在这一刻出现一次）。 */
const inviteCodes = ref<
  Partial<Record<Platform, { id: string; code: string; expiresAt: string }>>
>({});
const claimCode = ref('');
const claiming = ref(false);
const stoppingShare = ref<string | null>(null);
/** 正在撤销的分享码：挡住连点，第二次请求只会得到「不存在」。 */
const cancelingInvite = ref<string | null>(null);

/**
 * 能不能分享这个平台：凭据必须存在服务器上。
 *
 * 「仅本机」的 cookie 只存在于这台浏览器，网关拿不到就没法替受方取流 —— 这是物理条件。
 */
function canShare(platform: Platform): boolean {
  return modeOf(platform) === 'server';
}

/** 播放 VIP 歌曲时用谁的会员（按平台保存在 player store，下一次起播生效）。 */
function vipShareModeOf(platform: Platform): VipShareMode {
  return player.vipShareModeOf(platform);
}

function changeVipShareMode(platform: Platform, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (value === 'auto' || value === 'shared' || value === 'own') {
    player.setVipShareMode(platform, value);
  }
}

/**
 * 邀请链接用 **hash** 携带分享码（`/account#vip-share=CODE`），而不是查询参数：
 * hash 不会随请求发给服务器，也就不会出现在反向代理的访问日志里。
 */
function inviteLink(code: string): string {
  return `${location.origin}/account#vip-share=${encodeURIComponent(code)}`;
}

/** 到期时间的正向写法（`formatRelativeTime` 是给过去的时间用的，未来只会显示「刚刚」）。 */
function formatExpiry(iso: string): string {
  const diff = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return '已过期';
  const hour = 3_600_000;
  const day = 24 * hour;
  if (diff >= day) return `${Math.floor(diff / day)} 天后过期`;
  if (diff >= hour) return `${Math.floor(diff / hour)} 小时后过期`;
  return `${Math.max(1, Math.floor(diff / 60_000))} 分钟后过期`;
}

async function loadVipShares(): Promise<void> {
  vipLoading.value = true;
  vipError.value = '';
  try {
    vipShares.value = await vipShareApi.list();
    /*
     * 顺手清掉已经不在「待领取」里的码卡片：对方已经领取、或码已过期时，
     * 继续显示只会让人复制一个已经作废的邀请链接。
     */
    const next = { ...inviteCodes.value };
    for (const platform of PLATFORMS) {
      const shown = next[platform];
      if (shown && !vipShares.value.invites.some((invite) => invite.id === shown.id)) {
        delete next[platform];
      }
    }
    inviteCodes.value = next;
  } catch (error) {
    vipError.value = error instanceof Error ? error.message : '会员共享数据加载失败';
  } finally {
    vipLoading.value = false;
  }
}

async function createInvite(platform: Platform): Promise<void> {
  creatingInvite.value = platform;
  try {
    const result = await vipShareApi.createInvite(platform);
    inviteCodes.value[platform] = {
      id: result.invite.id,
      code: result.code,
      expiresAt: result.invite.expiresAt,
    };
    await loadVipShares();
    toast.success('分享码已生成，把邀请链接发给好友即可');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '生成分享码失败');
  } finally {
    creatingInvite.value = null;
  }
}

async function copyInviteLink(code: string): Promise<void> {
  const link = inviteLink(code);
  try {
    await navigator.clipboard.writeText(link);
    toast.success('邀请链接已复制');
  } catch {
    // 非 HTTPS 或浏览器不给剪贴板权限时退回手动复制。
    window.prompt('复制这个邀请链接发给好友：', link);
  }
}

async function claimShare(): Promise<void> {
  const code = claimCode.value.trim();
  if (!code) return;
  claiming.value = true;
  try {
    const { share } = await vipShareApi.claim(code);
    const name = share.user.nickname || share.user.username;
    toast.success(`已领取 ${name} 分享的${PLATFORM_LABEL[share.platform]}会员`);
    claimCode.value = '';
    // 从地址栏去掉一次性分享码：刷新页面时不该再提示领取。
    const url = new URL(location.href);
    url.searchParams.delete('vip-share');
    url.hash = '';
    history.replaceState(null, '', url.toString());
    await loadVipShares();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '领取失败');
  } finally {
    claiming.value = false;
  }
}

async function cancelInvite(invite: VipShareInvite): Promise<void> {
  if (cancelingInvite.value) return;
  cancelingInvite.value = invite.id;
  try {
    await vipShareApi.cancelInvite(invite.id);
    // 如果卡片上显示的正是这条码，一并摘掉：它已经不可能被领取，留着只会让人白复制。
    const shown = inviteCodes.value[invite.platform];
    if (shown?.id === invite.id) {
      const next = { ...inviteCodes.value };
      delete next[invite.platform];
      inviteCodes.value = next;
    }
    await loadVipShares();
    toast.success('分享码已撤销');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '撤销失败');
  } finally {
    cancelingInvite.value = null;
  }
}

async function stopShare(share: VipShareGrant): Promise<void> {
  const incoming = vipShares.value?.incoming.some((item) => item.id === share.id) ?? false;
  const name = share.user.nickname || share.user.username;
  const label = PLATFORM_LABEL[share.platform];
  const ok = await confirm.ask({
    title: '停用会员共享',
    message: incoming
      ? `停用后，你将立即失去 ${name} 分享的${label}会员。`
      : `停用后，${name} 将立即失去你分享的${label}会员。`,
    confirmLabel: '停用',
    danger: true,
  });
  if (!ok) return;

  stoppingShare.value = share.id;
  try {
    await vipShareApi.revoke(share.id);
    await loadVipShares();
    toast.success('会员共享已停用');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '停用失败');
  } finally {
    stoppingShare.value = null;
  }
}

/**
 * 已绑定账号可用于展示的头像地址，「一键取用」和下面的凭据卡片共用。
 *
 * **以上游返回的头像为准**：QQ 音乐的主页接口在 `Info.BaseInfo.Avatar` 里直接给一个头像链接 ——
 * QQ 号账号给 QQ 头像，微信登录的账号给微信头像（`thirdwx.qlogo.cn`），两者都是对的。
 * 上游是唯一的真相来源，我们不去猜。
 *
 * qlogo 只在**上游没给**时兜底（绑定时主页接口失败会退化到只从 cookie 读 musicid，那里没有头像），
 * 它唯一的好处是尺寸可自选（`s=640`，高分屏更清楚），但只能用在真 QQ 号上：
 * 微信登录时 musicid 是 19 位伪 uin（≈2^60，例如 1152921505385169200），拼 qlogo 只会得到坏图。
 */
const QQ_NUMBER = /^\d{5,11}$/;

function platformAvatarUrl(platform: Platform): string {
  const profile = credentials.profileOf(platform);
  const fromUpstream = profile?.avatar?.trim() ?? '';
  if (fromUpstream) return fromUpstream;

  if (platform === 'qq') {
    const qqNumber = profile?.userId?.trim() ?? '';
    // 真 QQ 号是 5~11 位；伪 uin 是 19 位，必须排除，否则拼出来就是坏链。
    if (QQ_NUMBER.test(qqNumber)) return `https://q1.qlogo.cn/g?b=qq&nk=${qqNumber}&s=640`;
  }
  return '';
}

/** 昵称旁边那个小标记：这份凭据是哪种登录拿到的。 */
const LOGIN_LABEL: Record<'qq' | 'wx', string> = { qq: 'QQ 登录', wx: '微信登录' };

function loginLabel(platform: Platform): string {
  const login = profileOf(platform)?.login;
  return login ? LOGIN_LABEL[login] : '';
}

/**
 * 昵称旁边的会员标识：`vip` 决定显不显示，`vipLabel`（上游字段名，ASCII）决定显示哪一档，
 * 具体的中文文案在 `formatVipLabel` 那张表里。
 *
 * 注意与歌曲列表里的「VIP」角标区分：那个来自单曲 `pay.pay_play`（这首歌要不要会员），
 * 这个是账号级的（这个账号是不是会员、是哪档），网易云读 `vipType`、QQ 音乐读 `get_vip_info`。
 * 上游没给（`vip` 缺省）时不显示 —— 「不知道」不是「不是会员」；给了 `vip` 但没给 `vipLabel`
 * （旧数据，或档位查询失败）时显示通用的「会员」——知道是会员、但不知道哪一档。
 */
function vipLabel(platform: Platform): string {
  const profile = profileOf(platform);
  if (!profile?.vip) return '';
  return formatVipLabel(platform, profile.vipLabel);
}

const avatarPresets = computed(() => [
  {
    key: 'netease',
    label: '网易云头像',
    url: platformAvatarUrl('netease'),
    reason: '未绑定网易云账号，或该账号没有返回头像',
  },
  {
    key: 'qq',
    // 叫「QQ 音乐头像」而不是「QQ 头像」：微信登录的账号这里取到的是微信头像，
    // 两者都是"这个 QQ 音乐账号的头像"，按平台命名才不含糊。
    label: 'QQ 音乐头像',
    url: platformAvatarUrl('qq'),
    reason: '未绑定 QQ 音乐账号，或该账号没有返回头像',
  },
]);

/** 点一下即填入并保存，省掉「先填地址再点保存」两步。 */
async function usePresetAvatar(url: string): Promise<void> {
  if (!url) return;
  avatarUrl.value = url;
  await saveProfile();
}

onMounted(async () => {
  await credentials.refreshLists();
  nickname.value = auth.user?.nickname ?? '';
  avatarUrl.value = auth.user?.avatar ?? '';
  void refreshAllStatus();
  void loadTogether();
  void loadVipShares();

  // 邀请链接（`/account#vip-share=CODE`）直接带入分享码，点一下「领取共享」即可。
  // 同时兼容旧的查询参数形式，免得已经发出去的链接失效。
  const preset =
    new URLSearchParams(location.hash.replace(/^#/, '')).get('vip-share') ??
    new URLSearchParams(location.search).get('vip-share');
  if (preset) {
    claimCode.value = preset.trim().toUpperCase();
    /*
     * 读完立刻从地址栏抹掉：分享码本身就是「领取凭证」，留在 URL 里会被写进历史记录，
     * 页面加载外部头像时也可能经由 Referer 带出去。
     */
    const url = new URL(location.href);
    url.searchParams.delete('vip-share');
    url.hash = '';
    history.replaceState(null, '', url.toString());
  }
});

async function refreshAllStatus(): Promise<void> {
  for (const platform of platforms) {
    if (!modeOf(platform)) continue;
    try {
      statusMap.value[platform] = await credentialApi.status(platform);
    } catch {
      statusMap.value[platform] = { bound: true, valid: false };
    }
  }
}

async function saveProfile(): Promise<void> {
  savingProfile.value = true;
  try {
    await auth.updateProfile({
      nickname: nickname.value.trim() || undefined,
      avatar: avatarUrl.value.trim() ? avatarUrl.value.trim() : null,
    });
    toast.success('资料已更新');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '保存失败');
  } finally {
    savingProfile.value = false;
  }
}

async function changePassword(): Promise<void> {
  if (newPassword.value !== confirmPassword.value) {
    toast.error('两次输入的新密码不一致');
    return;
  }
  savingPassword.value = true;
  try {
    await auth.changePassword(oldPassword.value, newPassword.value);
    toast.success('密码已更新，请重新登录');
    oldPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    auth.user = null;
    window.location.href = '/login';
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '修改失败');
  } finally {
    savingPassword.value = false;
  }
}

/** 删除账户：密码就是最后一道确认，服务端验证通过才删，成功即回登录页。 */
async function deleteAccount(): Promise<void> {
  const password = deletePassword.value;
  if (!password) return;

  deletingAccount.value = true;
  try {
    await auth.deleteAccount(password);
    toast.success('账户已删除');
    // deleteAccount 内部已清空登录态，直接回登录页。
    window.location.href = '/login';
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '删除失败');
    // 密码错了就留在原地，让用户重输。
  } finally {
    deletingAccount.value = false;
  }
}

async function unbind(platform: Platform): Promise<void> {
  const mode = modeOf(platform);
  const label = mode === 'server' ? '服务器上加密保存的' : '本机保存的';
  const ok = await confirm.ask({
    title: `解绑${PLATFORM_LABEL[platform]}`,
    message:
      mode === 'server'
        ? `${label}凭据将被删除，之后需要重新扫码登录才能继续使用该平台；你借出的该平台会员共享与还没被领取的邀请码会一并撤销。`
        : `${label}凭据将被删除，之后需要重新扫码登录才能继续使用该平台。`,
    confirmLabel: '解绑',
    danger: true,
  });
  if (!ok) return;
  try {
    await credentials.unbind(platform);
    delete statusMap.value[platform];
    // 服务端解绑会连带撤销该平台的共享，面板要立刻反映出来。
    if (mode === 'server') await loadVipShares();
    toast.success(`已解绑${PLATFORM_LABEL[platform]}`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '解绑失败');
  }
}

async function refresh(platform: Platform): Promise<void> {
  refreshing.value = platform;
  try {
    const result = await credentialApi.refresh(platform);
    if (!result.valid) {
      toast.error(result.message ?? '凭据已失效，请重新扫码登录');
      statusMap.value[platform] = { bound: true, valid: false };
      return;
    }
    // 「仅本机」模式刷新后拿到新凭据，需要写回浏览器存储。
    if (result.mode === 'local' && result.credential) {
      await credentials.saveLocal(
        platform,
        result.credential.cookie,
        result.profile ?? { nickname: PLATFORM_LABEL[platform] },
        result.credential.raw,
      );
    } else {
      await credentials.refreshLists();
    }
    /*
     * 不要乐观写 valid: true。这里只说明「刷新这个请求成功了」，凭据到底能不能用要问状态接口 ——
     * 乐观置真正是「提示刷新成功、一刷新页面又变回『凭据可能已失效』」的来源：
     * 上游没换出新凭据时（见 gateway 的 refreshServerCredential），芯片先骗自己一次，重新进页面才露馅。
     */
    const status = await credentialApi
      .status(platform)
      .catch(() => ({ bound: true, valid: false }));
    statusMap.value[platform] = status;
    if (status.valid) {
      toast.success(`${PLATFORM_LABEL[platform]}凭据已刷新`);
    } else {
      toast.error(`${PLATFORM_LABEL[platform]}凭据刷新后仍不可用，请重新扫码登录`);
    }
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '刷新失败');
  } finally {
    refreshing.value = null;
  }
}

async function onBound(): Promise<void> {
  await credentials.refreshLists();
  await refreshAllStatus();
}
</script>

<template>
  <div>
    <div style="padding: 4px 6px 16px">
      <h1 class="section-title">账户中心</h1>
      <span class="muted" style="font-size: 12.5px">
        Sakura 账号资料、第三方音乐账号与安全设置
      </span>
    </div>

    <!-- 账号资料 -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="user" :size="17" />
        <h2>账号资料</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">
          已绑定 {{ boundCount }} / {{ platforms.length }} 个音乐账号
        </span>
      </div>

      <div class="row" style="gap: 18px; flex-wrap: wrap; align-items: flex-start">
        <span
          class="avatar"
          style="width: 68px; height: 68px; font-size: 24px"
          :style="{ background: avatarGradient(auth.user?.username ?? 'sakura') }"
        >
          <img v-if="auth.user?.avatar" :src="auth.user.avatar" alt="" />
          <template v-else>{{ (auth.user?.nickname ?? 'S').slice(0, 1) }}</template>
        </span>

        <div class="stack" style="gap: 12px; flex: 1; min-width: 260px">
          <label class="stack" style="gap: 6px">
            <span class="field-label">用户名（不可修改）</span>
            <input class="input" :value="auth.user?.username" disabled />
          </label>
          <label class="stack" style="gap: 6px">
            <span class="field-label">昵称</span>
            <input v-model="nickname" class="input" maxlength="32" placeholder="展示用的名字" />
          </label>
          <label class="stack" style="gap: 6px">
            <span class="field-label">头像图片地址（留空使用渐变色头像）</span>
            <input v-model="avatarUrl" class="input" placeholder="https://..." />
          </label>

          <div class="stack" style="gap: 8px">
            <span class="field-label">或直接取用已绑定平台的头像</span>
            <div class="row" style="gap: 8px; flex-wrap: wrap; align-items: center">
              <button
                v-for="preset in avatarPresets"
                :key="preset.key"
                class="avatar-preset"
                type="button"
                :disabled="!preset.url || savingProfile"
                :title="preset.url ? `使用${preset.label}` : preset.reason"
                @click="usePresetAvatar(preset.url)"
              >
                <CoverArt
                  :src="preset.url"
                  :size="24"
                  radius="999px"
                  fallback-icon="user"
                  :seed="preset.key"
                />
                {{ preset.label }}
              </button>
            </div>
          </div>
          <div class="row" style="gap: 10px">
            <button class="btn btn-primary" type="button" :disabled="savingProfile" @click="saveProfile">
              {{ savingProfile ? '保存中…' : '保存资料' }}
            </button>
            <span class="muted" style="font-size: 12px">
              收藏 {{ stats?.favorites ?? 0 }} · 歌单 {{ stats?.playlists ?? 0 }} · 历史
              {{ stats?.history ?? 0 }}
            </span>
          </div>
        </div>
      </div>
    </section>

    <!-- 第三方音乐账号 -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="link" :size="17" />
        <h2>第三方音乐账号</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">
          扫码后需选择凭据保存位置
        </span>
      </div>

      <p class="muted" style="font-size: 12.5px; margin: 0 0 14px; line-height: 1.7">
        「保存在服务器」会以 AES-256-GCM 加密后写入 Sakura 的 PostgreSQL，可在任意设备使用；
        「仅保存在本机」只写入当前浏览器 IndexedDB，请求时临时透传给上游，服务器不落库、不记录。
      </p>

      <div class="cred-grid">
        <div v-for="platform in platforms" :key="platform" class="cred-card">
          <div class="row" style="gap: 12px">
            <!-- 头像与「一键取用」用同一套来源：以上游返回的头像为准，没给时才退到 qlogo 或占位图 -->
            <CoverArt
              :src="platformAvatarUrl(platform)"
              :size="46"
              radius="14px"
              fallback-icon="user"
              :seed="platform"
            />
            <div class="stack" style="gap: 3px; min-width: 0; flex: 1">
              <div class="row" style="gap: 8px">
                <strong>{{ PLATFORM_LABEL[platform] }}</strong>
                <span
                  v-if="modeOf(platform)"
                  class="tag"
                  :style="
                    modeOf(platform) === 'server'
                      ? 'color: var(--brand-600)'
                      : 'color: var(--success)'
                  "
                >
                  {{ modeOf(platform) === 'server' ? '服务器保存' : '仅本机' }}
                </span>
              </div>
              <!-- 昵称旁边标出是哪种登录拿到的（微信扫码 / QQ 扫码），两条链路的脾气完全不同。 -->
              <div class="row" style="gap: 6px; min-width: 0; font-size: 12px">
                <span class="muted truncate" style="min-width: 0">
                  {{ modeOf(platform) ? (profileOf(platform)?.nickname ?? '已绑定') : '未绑定' }}
                </span>
                <span v-if="loginLabel(platform)" class="tag" style="color: var(--text-soft); flex: none">
                  {{ loginLabel(platform) }}
                </span>
                <span v-if="vipLabel(platform)" class="tag" style="color: var(--brand-600); flex: none">
                  {{ vipLabel(platform) }}
                </span>
              </div>
            </div>
          </div>

          <div class="row" style="gap: 8px; margin-top: 14px; flex-wrap: wrap">
            <template v-if="modeOf(platform)">
              <button class="btn" type="button" :disabled="refreshing === platform" @click="refresh(platform)">
                <AppIcon name="refresh" :size="13" :class="{ spin: refreshing === platform }" />
                刷新凭据
              </button>
              <button class="btn btn-danger" type="button" @click="unbind(platform)">
                <AppIcon name="trash" :size="13" />
                解绑
              </button>
              <span
                v-if="statusMap[platform]"
                class="chip"
                :style="statusMap[platform]?.valid ? '' : 'color: var(--danger); border-color: rgba(224,69,58,.3)'"
              >
                {{ statusMap[platform]?.valid ? '凭据有效' : '凭据可能已失效' }}
              </span>
            </template>
            <button v-else class="btn btn-primary" type="button" @click="bindPlatform = platform">
              <AppIcon name="qr" :size="14" />
              扫码绑定
            </button>
          </div>
        </div>
      </div>

      <p class="muted" style="font-size: 12px; margin: 16px 0 0; line-height: 1.7">
        「仅本机」凭据保存在当前浏览器的 IndexedDB（{{ localCount > 0 ? `当前 ${localCount} 条` : '当前无' }}），
        服务器不落库、不记录；「服务器保存」的凭据可随时在上方解绑删除。
        <template v-if="credentials.serverItems.length > 0">
          最近一次更新：{{ formatRelativeTime(credentials.serverItems[0]?.updatedAt ?? '') }}。
        </template>
      </p>
    </section>

    <!-- 会员共享（账号级，与「一起听」房间内的共享无关） -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="link" :size="17" />
        <h2>会员共享</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">
          把你的会员借给指定的 Sakura Music 用户
        </span>
      </div>

      <p class="muted" style="font-size: 12.5px; margin: 0 0 8px; line-height: 1.7">
        生成分享码发给好友，对方领取后即可用你的会员播放 VIP 歌曲，直到任一方停用。
        只共享取流权限，cookie 不出网关；电台、推荐、平台歌单等仍用对方自己的账号。
      </p>
      <p class="muted" style="font-size: 12px; margin: 0 0 16px; line-height: 1.7">
        对方播放会记在你的账号上，可能占用并发设备数，请只分享给信任的人，随时可停用。
      </p>

      <p v-if="vipLoading" class="muted" style="font-size: 12.5px; margin: 0">正在加载…</p>
      <p v-else-if="vipError" class="muted" style="font-size: 12.5px; margin: 0">{{ vipError }}</p>

      <div v-else class="stack" style="gap: 16px">
        <div class="vip-grid">
          <div v-for="platform in platforms" :key="platform" class="vip-card">
            <div class="row" style="gap: 8px; align-items: center">
              <strong>{{ PLATFORM_LABEL[platform] }}</strong>
              <span
                class="tag"
                :style="canShare(platform) ? 'color: var(--success)' : 'color: var(--text-mute)'"
              >
                {{ canShare(platform) ? '可分享' : '无法分享' }}
              </span>
            </div>

            <p
              v-if="!canShare(platform)"
              class="muted"
              style="font-size: 11.5px; margin: 6px 0 0; line-height: 1.6"
            >
              该平台凭据没有保存在服务器上（未绑定，或当前是「仅本机」）。
              改成「服务器保存」后，网关才能代好友取流。
            </p>

            <template v-else>
              <button
                class="btn"
                type="button"
                style="margin-top: 10px"
                :disabled="creatingInvite === platform"
                @click="createInvite(platform)"
              >
                <AppIcon name="plus" :size="13" />
                {{ creatingInvite === platform ? '生成中…' : '生成分享码' }}
              </button>

              <div v-if="inviteCodes[platform]" class="vip-code">
                <code>{{ inviteCodes[platform]!.code }}</code>
                <button
                  class="btn"
                  type="button"
                  @click="copyInviteLink(inviteCodes[platform]!.code)"
                >
                  <AppIcon name="copy" :size="13" />
                  复制邀请链接
                </button>
                <span class="muted" style="font-size: 11.5px">
                  {{ formatExpiry(inviteCodes[platform]!.expiresAt) }}
                </span>
              </div>
            </template>
          </div>
        </div>

        <!-- 领取别人的分享 -->
        <div class="stack" style="gap: 6px">
          <span class="field-label">领取别人的分享</span>
          <div class="row" style="gap: 8px; flex-wrap: wrap">
            <input
              v-model="claimCode"
              class="input"
              style="flex: 1; min-width: 180px"
              maxlength="14"
              placeholder="输入好友给你的分享码"
              @keyup.enter="claimShare"
            />
            <button
              class="btn btn-primary"
              type="button"
              :disabled="!claimCode.trim() || claiming"
              @click="claimShare"
            >
              {{ claiming ? '领取中…' : '领取共享' }}
            </button>
          </div>
        </div>

        <!-- 待领取的分享码 -->
        <div v-if="vipShares && vipShares.invites.length > 0" class="stack" style="gap: 6px">
          <span class="field-label">我已生成、还没被领取的分享码（分享码只在生成时显示一次）</span>
          <ul class="vip-list">
            <li v-for="invite in vipShares.invites" :key="invite.id" class="vip-row">
              <span class="stack" style="gap: 1px; min-width: 0; flex: 1">
                <strong>{{ PLATFORM_LABEL[invite.platform] }} 分享码</strong>
                <span class="muted" style="font-size: 11.5px">
                  {{ formatRelativeTime(invite.createdAt) }}生成 · {{ formatExpiry(invite.expiresAt) }}
                </span>
              </span>
              <button
                class="btn btn-danger"
                type="button"
                :disabled="cancelingInvite === invite.id"
                @click="cancelInvite(invite)"
              >
                撤销
              </button>
            </li>
          </ul>
        </div>

        <!-- 我分享给谁 -->
        <div v-if="vipShares && vipShares.outgoing.length > 0" class="stack" style="gap: 6px">
          <span class="field-label">我分享给</span>
          <ul class="vip-list">
            <li v-for="share in vipShares.outgoing" :key="share.id" class="vip-row">
              <span class="stack" style="gap: 1px; min-width: 0; flex: 1">
                <strong class="truncate">{{ share.user.nickname || share.user.username }}</strong>
                <span class="muted" style="font-size: 11.5px">
                  {{ PLATFORM_LABEL[share.platform] }} 会员 · {{ formatRelativeTime(share.createdAt) }}领取
                </span>
              </span>
              <button
                class="btn btn-danger"
                type="button"
                :disabled="stoppingShare === share.id"
                @click="stopShare(share)"
              >
                停用
              </button>
            </li>
          </ul>
        </div>

        <!-- 我正在借用谁 -->
        <div v-if="vipShares && vipShares.incoming.length > 0" class="stack" style="gap: 6px">
          <span class="row" style="gap: 8px; align-items: baseline">
            <span class="field-label">我正在借用</span>
            <span class="muted" style="font-size: 11.5px">仅影响 VIP 歌曲的鉴权</span>
          </span>
          <ul class="vip-list">
            <li v-for="share in vipShares.incoming" :key="share.id" class="vip-row">
              <span class="stack" style="gap: 1px; min-width: 0; flex: 1">
                <strong class="truncate">{{ share.user.nickname || share.user.username }}</strong>
                <span class="muted" style="font-size: 11.5px">
                  {{ PLATFORM_LABEL[share.platform] }} 会员 · {{ formatRelativeTime(share.createdAt) }}领取
                </span>
              </span>
              <select
                class="input vip-mode"
                :value="vipShareModeOf(share.platform)"
                title="播放 VIP 歌曲时用谁的会员（普通歌曲始终用你自己的账号）"
                @change="changeVipShareMode(share.platform, $event)"
              >
                <option value="auto">自动</option>
                <option value="shared">优先 TA 的</option>
                <option value="own">仅自己</option>
              </select>
              <button
                class="btn"
                type="button"
                :disabled="stoppingShare === share.id"
                @click="stopShare(share)"
              >
                停用
              </button>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <!-- 修改密码 -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="lock" :size="17" />
        <h2>修改密码</h2>
      </div>
      <div class="row" style="gap: 10px; flex-wrap: wrap; align-items: flex-end">
        <label class="stack" style="gap: 6px; flex: 1; min-width: 180px">
          <span class="field-label">当前密码</span>
          <input v-model="oldPassword" class="input" type="password" autocomplete="current-password" />
        </label>
        <label class="stack" style="gap: 6px; flex: 1; min-width: 180px">
          <span class="field-label">新密码</span>
          <input v-model="newPassword" class="input" type="password" autocomplete="new-password" />
        </label>
        <label class="stack" style="gap: 6px; flex: 1; min-width: 180px">
          <span class="field-label">确认新密码</span>
          <input v-model="confirmPassword" class="input" type="password" autocomplete="new-password" />
        </label>
        <button
          class="btn btn-primary"
          type="button"
          :disabled="savingPassword || !oldPassword || !newPassword"
          @click="changePassword"
        >
          {{ savingPassword ? '提交中…' : '修改密码' }}
        </button>
      </div>
      <p class="muted" style="font-size: 12px; margin: 12px 0 0">修改后所有设备的登录态都会失效，需要重新登录。</p>
    </section>

    <!-- 危险操作：删除账户 -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="trash" :size="17" />
        <h2>危险操作</h2>
      </div>
      <p class="muted" style="font-size: 12.5px; line-height: 1.7; margin: 0 0 14px">
        删除账户会永久清除你的所有数据：歌单、收藏、播放历史、第三方音乐账号绑定、一起听记录。
        此操作不可恢复。
      </p>
      <div class="row" style="gap: 10px; flex-wrap: wrap; align-items: flex-end">
        <label class="stack" style="gap: 6px; flex: 1; min-width: 200px">
          <span class="field-label">输入密码确认删除</span>
          <input
            v-model="deletePassword"
            class="input"
            type="password"
            placeholder="请输入登录密码"
            @keyup.enter="deleteAccount"
          />
        </label>
        <button
          class="btn btn-danger"
          type="button"
          :disabled="deletingAccount || !deletePassword"
          @click="deleteAccount"
        >
          {{ deletingAccount ? '删除中…' : '删除账户' }}
        </button>
      </div>
    </section>

    <!-- 一起听 -->
    <section class="glass panel">
      <div class="panel-title">
        <AppIcon name="users" :size="17" />
        <h2>一起听</h2>
        <span
          v-if="together && together.partnerCount > 0"
          class="muted"
          style="font-size: 12px; margin-left: auto"
        >
          和 {{ together.partnerCount }} 位好友一起听过
        </span>
      </div>

      <p v-if="togetherLoading" class="muted" style="font-size: 12.5px; margin: 0">正在统计…</p>
      <p v-else-if="togetherError" class="muted" style="font-size: 12.5px; margin: 0">
        {{ togetherError }}
      </p>

      <template v-else-if="together">
        <p
          v-if="together.partners.length === 0"
          class="muted"
          style="font-size: 12.5px; margin: 0; line-height: 1.7"
        >
          还没有和别人一起听过。点播放条上的「一起听」创建房间，把房间码或邀请链接发给好友即可开始。
        </p>

        <template v-else>
          <div class="together-stats">
            <div class="together-stat">
              <span class="muted">累计时长</span>
              <strong>{{ formatTogetherDuration(together.totalSeconds) }}</strong>
            </div>
            <div class="together-stat">
              <span class="muted">一起听过的伙伴</span>
              <strong>{{ together.partnerCount }} 人</strong>
            </div>
            <!-- 次数来自明细表：那张表被删掉时服务端给 null，这里就整个不出现。 -->
            <div v-if="together.sessionCount !== null" class="together-stat">
              <span class="muted">一起听次数</span>
              <strong>{{ together.sessionCount }} 次</strong>
            </div>
          </div>

          <ul class="together-partner-list">
            <li v-for="partner in together.partners" :key="partner.userId">
              <!-- 整行都是按钮：点开看这位好友的每次一起听记录。 -->
              <button class="together-partner-row" type="button" @click="openPartner(partner)">
                <span
                  class="avatar"
                  :style="{
                    width: '38px',
                    height: '38px',
                    fontSize: '15px',
                    background: avatarGradient(partner.nickname || partner.userId),
                  }"
                >
                  <img v-if="partner.avatar" :src="partner.avatar" alt="" />
                  <template v-else>{{ (partner.nickname || '友').slice(0, 1) }}</template>
                </span>
                <span class="stack" style="gap: 1px; min-width: 0; flex: 1">
                  <strong class="truncate">{{ partner.nickname }}</strong>
                  <span class="muted truncate" style="font-size: 11.5px">
                    最近 {{ formatRelativeTime(partner.lastAt) }}
                  </span>
                </span>
                <strong class="together-partner-time">
                  {{ formatTogetherDuration(partner.seconds) }}
                </strong>
                <AppIcon name="chevron-right" :size="15" class="together-partner-more" />
              </button>
            </li>
          </ul>
        </template>
      </template>
    </section>

    <QrBindDialog :platform="bindPlatform" @close="bindPlatform = null" @bound="onBound" />

    <TogetherPartnerDialog
      :visible="openPartnerId !== null"
      :partner-id="openPartnerId"
      :partner-name="openPartnerName"
      @close="openPartnerId = null"
    />
  </div>
</template>

<style scoped>
/* 一键取用平台头像的小胶囊：左边是缩略图，右边是平台名。 */
.avatar-preset {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 3px 12px 3px 4px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-strong);
  color: var(--text-soft);
  font-size: 12px;
  font-weight: 650;
  transition: all 0.18s ease;
}

.avatar-preset:hover:not(:disabled) {
  color: var(--brand-600);
  border-color: var(--brand-300);
  transform: translateY(-1px);
}

.avatar-preset:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* ------------------------------ 一起听 ------------------------------ */
.together-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 26px;
  margin-bottom: 14px;
}

.together-stat {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}

/* 数字要比标签大得多：这一块就是给人看"听了多久"的。 */
.together-stat strong {
  font-size: 20px;
  font-variant-numeric: tabular-nums;
}

.together-partner-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.together-partner-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  /* 整行是个按钮：清掉浏览器给 button 的默认外观，只留我们自己的。 */
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    background 0.16s ease,
    border-color 0.16s ease;
}

.together-partner-row:hover {
  background: var(--surface-hover);
  border-color: var(--brand-300);
}

.together-partner-time {
  flex: none;
  color: var(--brand-600);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

/* 右端的小箭头：提示这一行可以点开。 */
.together-partner-more {
  flex: none;
  color: var(--text-mute);
}

/* ------------------------------ 会员共享 ------------------------------ */
.vip-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}

.vip-card {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
}

/* 刚生成的分享码：等宽字，方便手抄或核对。 */
.vip-code {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
}

.vip-code code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 14px;
  letter-spacing: 0.12em;
  color: var(--brand-600);
}

.vip-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.vip-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
}

/* 「VIP 播放用谁」的小下拉：别让它被 flex 拉宽。 */
.vip-mode {
  flex: none;
  width: auto;
  padding: 4px 8px;
  font-size: 12px;
}
</style>
