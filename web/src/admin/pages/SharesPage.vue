<script setup lang="ts">
import { computed, onActivated, reactive, ref } from 'vue';
import { adminApi } from '@/api';
import {
  PLATFORM_COLOR,
  PLATFORM_LABEL,
  type AdminCredentialItem,
  type AdminVipInvite,
  type AdminVipShare,
  type AdminVipShareOverview,
  type Platform,
} from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import AdminPageHeader from '@/admin/pages/AdminPageHeader.vue';
import {
  ADMIN_DEFAULT_PAGE_SIZE,
  ADMIN_PAGE_SIZES,
  adminErrorMessage,
  credentialStatusColor,
  credentialStatusLabel,
  displayName,
} from '@/admin/shared';
import { useConfirm } from '@/composables/useConfirm';
import { useToast } from '@/composables/useToast';
import { formatRelativeTime, formatSessionTime } from '@/utils/format';

const toast = useToast();
const confirm = useConfirm();

/* ------------------------------ 全站凭据 ------------------------------ */

const credItems = ref<AdminCredentialItem[]>([]);
const credTotal = ref(0);
const credPage = ref(1);
const credLoading = ref(false);
const credError = ref('');
const credLimit = ref(ADMIN_DEFAULT_PAGE_SIZE);
const credFilters = reactive<{ platform: '' | Platform; status: string }>({
  platform: '',
  status: '',
});

const credPageCount = computed(() => Math.max(1, Math.ceil(credTotal.value / credLimit.value)));

async function loadCredentials(): Promise<void> {
  credLoading.value = true;
  credError.value = '';
  try {
    const result = await adminApi.credentials({
      platform: credFilters.platform || undefined,
      status: credFilters.status || undefined,
      page: credPage.value,
      limit: credLimit.value,
    });
    credItems.value = result.items;
    credTotal.value = result.total;
  } catch (error) {
    credError.value = adminErrorMessage(error, '凭据列表加载失败');
  } finally {
    credLoading.value = false;
  }
}

function reloadCredentialsFromFirstPage(): void {
  credPage.value = 1;
  void loadCredentials();
}

function goCredPage(page: number): void {
  if (credLoading.value || page < 1 || page > credPageCount.value) return;
  credPage.value = page;
  void loadCredentials();
}

/** 切换每页条数：页码回到第一页，避免落在已不存在的页上。 */
function changeCredLimit(event: Event): void {
  credLimit.value = Number((event.target as HTMLSelectElement).value);
  credPage.value = 1;
  void loadCredentials();
}

/* ------------------------------ 会员共享 ------------------------------ */

const vipOverview = ref<AdminVipShareOverview | null>(null);
const vipLoading = ref(false);
const vipError = ref('');
const revokingShare = ref<string | null>(null);
const cancelingInvite = ref<string | null>(null);

async function loadVipShares(): Promise<void> {
  vipLoading.value = true;
  vipError.value = '';
  try {
    vipOverview.value = await adminApi.vipShares();
  } catch (error) {
    vipError.value = adminErrorMessage(error, '共享数据加载失败');
  } finally {
    vipLoading.value = false;
  }
}

async function revokeShare(share: AdminVipShare): Promise<void> {
  if (revokingShare.value) return;
  const ok = await confirm.ask({
    title: '强制撤销共享',
    message: `撤销后，${displayName(share.grantee)} 将立即失去 ${displayName(share.owner)} 分享的${PLATFORM_LABEL[share.platform]}会员。`,
    confirmLabel: '撤销',
    danger: true,
  });
  if (!ok) return;

  revokingShare.value = share.id;
  try {
    await adminApi.revokeShare(share.id);
    toast.success('共享已撤销');
    await loadVipShares();
  } catch (error) {
    toast.error(adminErrorMessage(error, '撤销失败'));
  } finally {
    revokingShare.value = null;
  }
}

async function cancelInvite(invite: AdminVipInvite): Promise<void> {
  if (cancelingInvite.value) return;
  const ok = await confirm.ask({
    title: '作废邀请码',
    message: `作废后，${displayName(invite.owner)} 生成的这枚${PLATFORM_LABEL[invite.platform]}邀请码将无法再被领取。`,
    confirmLabel: '作废',
    danger: true,
  });
  if (!ok) return;

  cancelingInvite.value = invite.id;
  try {
    await adminApi.cancelInvite(invite.id);
    toast.success('邀请码已作废');
    await loadVipShares();
  } catch (error) {
    toast.error(adminErrorMessage(error, '作废失败'));
  } finally {
    cancelingInvite.value = null;
  }
}

onActivated(() => {
  void loadCredentials();
  void loadVipShares();
});
</script>

<template>
  <div>
    <AdminPageHeader
      icon="link"
      title="共享与凭据"
      description="全站第三方凭据、会员共享与待领取邀请码"
      tone="shares"
    />

    <section class="admin-section">
      <div class="panel-title">
        <AppIcon name="server" :size="17" />
        <h2>全站凭据</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">共 {{ credTotal }} 条</span>
      </div>

      <div class="admin-filters">
        <select
          v-model="credFilters.platform"
          class="input admin-select"
          @change="reloadCredentialsFromFirstPage"
        >
          <option value="">全部平台</option>
          <option value="netease">网易云</option>
          <option value="qq">QQ 音乐</option>
        </select>
        <select
          v-model="credFilters.status"
          class="input admin-select"
          @change="reloadCredentialsFromFirstPage"
        >
          <option value="">全部状态</option>
          <option value="active">有效</option>
          <option value="invalid">已失效</option>
        </select>
        <button
          class="btn"
          type="button"
          :disabled="credLoading"
          @click="reloadCredentialsFromFirstPage"
        >
          <AppIcon name="refresh" :size="13" :class="{ spin: credLoading }" />
          刷新
        </button>
      </div>

      <p v-if="credLoading && credItems.length === 0" class="muted admin-hint">
        正在加载凭据…
      </p>
      <p v-else-if="credError" class="muted admin-hint">{{ credError }}</p>
      <p v-else-if="credItems.length === 0" class="muted admin-hint">没有匹配的凭据。</p>

      <template v-else>
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>用户</th>
                <th>平台</th>
                <th>状态</th>
                <th>最后错误</th>
                <th>最后检查</th>
                <th>更新时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in credItems" :key="`${item.userId}-${item.platform}`">
                <td class="admin-cell-primary">
                  <span class="stack" style="gap: 0; min-width: 0">
                    <strong class="truncate">{{ item.nickname || item.username }}</strong>
                    <span class="muted" style="font-size: 11.5px">@{{ item.username }}</span>
                  </span>
                </td>
                <td data-label="平台">
                  <span class="tag" :style="{ color: PLATFORM_COLOR[item.platform] }">
                    {{ PLATFORM_LABEL[item.platform] }}
                  </span>
                </td>
                <td data-label="状态">
                  <span class="tag" :style="{ color: credentialStatusColor(item.status) }">
                    {{ credentialStatusLabel(item.status) }}
                  </span>
                </td>
                <td
                  class="muted truncate admin-cell-wide"
                  style="max-width: 260px"
                  data-label="最后错误"
                  :title="item.lastError ?? ''"
                >
                  {{ item.lastError || '—' }}
                </td>
                <td class="muted" style="white-space: nowrap" data-label="最后检查">
                  {{ item.lastCheckedAt ? formatSessionTime(item.lastCheckedAt) : '未检查' }}
                </td>
                <td class="muted" style="white-space: nowrap" data-label="更新时间">
                  {{ formatSessionTime(item.updatedAt) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <div class="admin-page-meta">
            <span class="muted">
              共 {{ credTotal }} 条 · 第 {{ credPage }} / {{ credPageCount }} 页
            </span>
            <label class="muted admin-page-size">
              每页
              <select
                class="input admin-select"
                :value="credLimit"
                :disabled="credLoading"
                @change="changeCredLimit"
              >
                <option v-for="size in ADMIN_PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
              </select>
            </label>
          </div>
          <div class="row" style="gap: 8px">
            <button
              class="btn btn-mini"
              type="button"
              :disabled="credPage <= 1 || credLoading"
              @click="goCredPage(credPage - 1)"
            >
              上一页
            </button>
            <button
              class="btn btn-mini"
              type="button"
              :disabled="credPage >= credPageCount || credLoading"
              @click="goCredPage(credPage + 1)"
            >
              下一页
            </button>
          </div>
        </div>
      </template>
    </section>

    <section class="admin-section">
      <div class="panel-title">
        <AppIcon name="link" :size="17" />
        <h2>生效中的会员共享</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">
          {{ vipOverview?.shares.length ?? 0 }} 条
        </span>
      </div>

      <p v-if="vipLoading && !vipOverview" class="muted admin-hint">正在加载共享…</p>
      <p v-else-if="vipError" class="muted admin-hint">{{ vipError }}</p>
      <p v-else-if="!vipOverview || vipOverview.shares.length === 0" class="muted admin-hint">
        当前没有生效中的共享。
      </p>
      <ul v-else class="admin-detail-list">
        <li v-for="share in vipOverview.shares" :key="share.id" class="admin-detail-row">
          <span class="row" style="gap: 6px; min-width: 0; flex-wrap: wrap">
            <strong class="truncate">{{ displayName(share.owner) }}</strong>
            <AppIcon name="chevron-right" :size="13" class="muted" />
            <strong class="truncate">{{ displayName(share.grantee) }}</strong>
            <span class="tag" :style="{ color: PLATFORM_COLOR[share.platform] }">
              {{ PLATFORM_LABEL[share.platform] }}
            </span>
            <span class="muted" style="font-size: 11.5px">
              {{ formatRelativeTime(share.createdAt) }}创建
            </span>
          </span>
          <button
            class="btn btn-mini btn-danger"
            type="button"
            :disabled="revokingShare === share.id"
            @click="revokeShare(share)"
          >
            撤销
          </button>
        </li>
      </ul>
    </section>

    <section class="admin-section">
      <div class="panel-title">
        <AppIcon name="clock" :size="17" />
        <h2>待领取邀请码</h2>
        <span class="muted" style="font-size: 12px; margin-left: auto">
          {{ vipOverview?.invites.length ?? 0 }} 条
        </span>
      </div>

      <p v-if="vipLoading && !vipOverview" class="muted admin-hint">正在加载邀请码…</p>
      <p v-else-if="vipError" class="muted admin-hint">{{ vipError }}</p>
      <p v-else-if="!vipOverview || vipOverview.invites.length === 0" class="muted admin-hint">
        当前没有待领取的邀请码。
      </p>
      <ul v-else class="admin-detail-list">
        <li v-for="invite in vipOverview.invites" :key="invite.id" class="admin-detail-row">
          <span class="row" style="gap: 6px; min-width: 0; flex-wrap: wrap">
            <strong class="truncate">{{ displayName(invite.owner) }}</strong>
            <span class="tag" :style="{ color: PLATFORM_COLOR[invite.platform] }">
              {{ PLATFORM_LABEL[invite.platform] }}
            </span>
            <span class="muted" style="font-size: 11.5px">
              {{ formatSessionTime(invite.expiresAt) }} 过期
            </span>
          </span>
          <button
            class="btn btn-mini btn-danger"
            type="button"
            :disabled="cancelingInvite === invite.id"
            @click="cancelInvite(invite)"
          >
            作废
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>
