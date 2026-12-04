<script setup lang="ts">
import { computed, onActivated, onUnmounted, reactive, ref } from 'vue';
import { adminApi } from '@/api';
import type { AdminSession } from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import AdminPageHeader from '@/admin/pages/AdminPageHeader.vue';
import {
  ADMIN_DEFAULT_PAGE_SIZE,
  ADMIN_PAGE_SIZES,
  adminErrorMessage,
  describeUserAgent,
} from '@/admin/shared';
import { useConfirm } from '@/composables/useConfirm';
import { useToast } from '@/composables/useToast';
import { formatSessionTime } from '@/utils/format';

const props = defineProps<{ currentUserId?: string }>();

const toast = useToast();
const confirm = useConfirm();

const sessions = ref<AdminSession[]>([]);
const sessionsTotal = ref(0);
const sessionsPage = ref(1);
const sessionsLimit = ref(ADMIN_DEFAULT_PAGE_SIZE);
const sessionsLoading = ref(false);
const sessionsError = ref('');
const filters = reactive({ query: '', status: '' as '' | 'active' | 'expired' });
const revoking = ref<string | null>(null);

const pageCount = computed(() => Math.max(1, Math.ceil(sessionsTotal.value / sessionsLimit.value)));

async function loadSessions(): Promise<void> {
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const result = await adminApi.sessions({
      query: filters.query.trim() || undefined,
      status: filters.status || undefined,
      page: sessionsPage.value,
      limit: sessionsLimit.value,
    });
    sessions.value = result.items;
    sessionsTotal.value = result.total;
  } catch (error) {
    sessionsError.value = adminErrorMessage(error, '加载登录会话失败');
  } finally {
    sessionsLoading.value = false;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;

function onSearchInput(): void {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    sessionsPage.value = 1;
    void loadSessions();
  }, 320);
}

function reloadFromFirstPage(): void {
  sessionsPage.value = 1;
  void loadSessions();
}

function goPage(page: number): void {
  const next = Math.min(pageCount.value, Math.max(1, page));
  if (next === sessionsPage.value) return;
  sessionsPage.value = next;
  void loadSessions();
}

/** 切换每页条数：页码回到第一页，避免落在已不存在的页上。 */
function changeSessionsLimit(event: Event): void {
  sessionsLimit.value = Number((event.target as HTMLSelectElement).value);
  sessionsPage.value = 1;
  void loadSessions();
}

async function revokeSession(session: AdminSession): Promise<void> {
  if (revoking.value) return;
  const self = String(session.userId) === String(props.currentUserId);
  const ok = await confirm.ask({
    title: '强制下线',
    message: self
      ? '这是你自己的登录会话，踢下线后当前页面会立即失效，需要重新登录。确定继续吗？'
      : `将吊销 ${session.nickname || session.username} 在 ${describeUserAgent(
          session.userAgent,
        )} 上的登录会话，对方下一次请求就需要重新登录。`,
    confirmLabel: '踢下线',
    danger: true,
  });
  if (!ok) return;

  revoking.value = session.id;
  try {
    await adminApi.revokeSession(session.id);
    toast.success('会话已失效');
    if (sessions.value.length === 1 && sessionsPage.value > 1) {
      sessionsPage.value -= 1;
    }
    await loadSessions();
  } catch (error) {
    toast.error(adminErrorMessage(error, '操作失败'));
  } finally {
    revoking.value = null;
  }
}

onUnmounted(() => clearTimeout(searchTimer));
onActivated(() => void loadSessions());
</script>

<template>
  <div>
    <AdminPageHeader
      icon="clock"
      title="登录会话"
      description="全站登录会话，可按用户或状态筛选并强制下线"
      tone="sessions"
    >
      <span class="admin-hero-badge">共 {{ sessionsTotal }} 个会话</span>
    </AdminPageHeader>

    <section class="admin-section">
      <div class="admin-filters">
        <input
          v-model="filters.query"
          class="input admin-search"
          type="search"
          placeholder="搜索用户名或昵称"
          @input="onSearchInput"
          @keyup.enter="reloadFromFirstPage"
        />
        <select v-model="filters.status" class="input admin-select" @change="reloadFromFirstPage">
          <option value="">全部状态</option>
          <option value="active">有效</option>
          <option value="expired">已过期</option>
        </select>
        <button class="btn" type="button" :disabled="sessionsLoading" @click="reloadFromFirstPage">
          <AppIcon name="refresh" :size="13" :class="{ spin: sessionsLoading }" />
          刷新
        </button>
      </div>

      <p v-if="sessionsLoading && sessions.length === 0" class="muted admin-hint">
        正在加载会话…
      </p>
      <p v-else-if="sessionsError" class="muted admin-hint">{{ sessionsError }}</p>
      <p v-else-if="sessions.length === 0" class="muted admin-hint">没有匹配的登录会话。</p>

      <template v-else>
        <div class="admin-table-wrap">
          <table class="admin-table" style="min-width: 860px">
            <thead>
              <tr>
                <th>用户</th>
                <th>设备</th>
                <th>创建时间</th>
                <th>到期时间</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="session in sessions" :key="session.id">
                <td class="admin-cell-primary">
                  <span class="stack" style="gap: 0; min-width: 0">
                    <strong class="truncate">{{ session.nickname || session.username }}</strong>
                    <span class="muted" style="font-size: 11.5px">@{{ session.username }}</span>
                  </span>
                </td>
                <td
                  data-label="设备"
                  class="muted admin-cell-wide"
                  style="max-width: 320px"
                  :title="session.userAgent ?? ''"
                >
                  <span class="truncate" style="display: block">
                    {{ describeUserAgent(session.userAgent) }}
                  </span>
                </td>
                <td data-label="创建时间" class="muted" style="white-space: nowrap">
                  {{ formatSessionTime(session.createdAt) }}
                </td>
                <td data-label="到期时间" class="muted" style="white-space: nowrap">
                  {{ formatSessionTime(session.expiresAt) }}
                </td>
                <td data-label="状态">
                  <span
                    class="tag"
                    :style="
                      session.expired ? 'color: var(--text-mute)' : 'color: var(--success)'
                    "
                  >
                    {{ session.expired ? '已过期' : '有效' }}
                  </span>
                </td>
                <td class="admin-cell-actions">
                  <button
                    class="btn btn-mini btn-danger"
                    type="button"
                    :disabled="revoking === session.id"
                    @click="revokeSession(session)"
                  >
                    {{ revoking === session.id ? '处理中…' : '踢下线' }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <div class="admin-page-meta">
            <span class="muted">
              共 {{ sessionsTotal }} 条 · 第 {{ sessionsPage }} / {{ pageCount }} 页
            </span>
            <label class="muted admin-page-size">
              每页
              <select
                class="input admin-select"
                :value="sessionsLimit"
                :disabled="sessionsLoading"
                @change="changeSessionsLimit"
              >
                <option v-for="size in ADMIN_PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
              </select>
            </label>
          </div>
          <div class="row" style="gap: 8px">
            <button
              class="btn btn-mini"
              type="button"
              :disabled="sessionsPage <= 1 || sessionsLoading"
              @click="goPage(sessionsPage - 1)"
            >
              上一页
            </button>
            <button
              class="btn btn-mini"
              type="button"
              :disabled="sessionsPage >= pageCount || sessionsLoading"
              @click="goPage(sessionsPage + 1)"
            >
              下一页
            </button>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>
