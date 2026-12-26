<script setup lang="ts">
import { computed, onActivated, onUnmounted, reactive, ref } from 'vue';
import { adminApi } from '@/api';
import type { AdminDevice } from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import AdminPageHeader from '@/admin/pages/AdminPageHeader.vue';
import {
  ADMIN_DEFAULT_PAGE_SIZE,
  ADMIN_PAGE_SIZES,
  adminErrorMessage,
  deviceKey,
  deviceKindText,
} from '@/admin/shared';
import { useConfirm } from '@/composables/useConfirm';
import { useToast } from '@/composables/useToast';
import { formatRelativeTime, formatSessionTime } from '@/utils/format';

const toast = useToast();
const confirm = useConfirm();

const devices = ref<AdminDevice[]>([]);
const devicesTotal = ref(0);
const devicesPage = ref(1);
const devicesLimit = ref(ADMIN_DEFAULT_PAGE_SIZE);
const devicesLoading = ref(false);
const devicesError = ref('');
const filters = reactive({
  query: '',
  kind: '' as '' | 'web' | 'android' | 'windows' | 'macos' | 'linux',
});
const kicking = ref<string | null>(null);

const pageCount = computed(() => Math.max(1, Math.ceil(devicesTotal.value / devicesLimit.value)));

async function loadDevices(): Promise<void> {
  devicesLoading.value = true;
  devicesError.value = '';
  try {
    const result = await adminApi.devices({
      query: filters.query.trim() || undefined,
      kind: filters.kind || undefined,
      page: devicesPage.value,
      limit: devicesLimit.value,
    });
    devices.value = result.items;
    devicesTotal.value = result.total;
  } catch (error) {
    devicesError.value = adminErrorMessage(error, '加载在线设备失败');
  } finally {
    devicesLoading.value = false;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;

function onSearchInput(): void {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    devicesPage.value = 1;
    void loadDevices();
  }, 320);
}

function reloadFromFirstPage(): void {
  devicesPage.value = 1;
  void loadDevices();
}

function goPage(page: number): void {
  const next = Math.min(pageCount.value, Math.max(1, page));
  if (next === devicesPage.value) return;
  devicesPage.value = next;
  void loadDevices();
}

/** 切换每页条数：页码回到第一页，避免落在已不存在的页上。 */
function changeDevicesLimit(event: Event): void {
  devicesLimit.value = Number((event.target as HTMLSelectElement).value);
  devicesPage.value = 1;
  void loadDevices();
}

async function kickDevice(device: AdminDevice): Promise<void> {
  if (kicking.value) return;
  const ok = await confirm.ask({
    title: '断开设备',
    message: `将断开 ${device.nickname || device.username || '该用户'} 的设备「${device.name}」。客户端如果仍在运行，通常会自行重连。`,
    confirmLabel: '断开',
    danger: true,
  });
  if (!ok) return;

  kicking.value = deviceKey(device);
  try {
    await adminApi.kickDevice(device.userId, device.deviceId);
    toast.success('设备已断开');
    if (devices.value.length === 1 && devicesPage.value > 1) {
      devicesPage.value -= 1;
    }
    await loadDevices();
  } catch (error) {
    toast.error(adminErrorMessage(error, '操作失败'));
  } finally {
    kicking.value = null;
  }
}

onUnmounted(() => clearTimeout(searchTimer));
onActivated(() => void loadDevices());
</script>

<template>
  <div>
    <AdminPageHeader
      icon="device"
      title="在线设备"
      description="正在通过长连接在线的设备与当前播放状态"
      tone="devices"
    >
      <span class="admin-hero-badge">共 {{ devicesTotal }} 台设备</span>
    </AdminPageHeader>

    <section class="admin-section">
      <div class="admin-filters">
        <input
          v-model="filters.query"
          class="input admin-search"
          type="search"
          placeholder="搜索用户或设备名"
          @input="onSearchInput"
          @keyup.enter="reloadFromFirstPage"
        />
        <select v-model="filters.kind" class="input admin-select" @change="reloadFromFirstPage">
          <option value="">全部形态</option>
          <option value="web">网页端</option>
          <option value="windows">Windows</option>
          <option value="macos">macOS</option>
          <option value="linux">Linux</option>
          <option value="android">Android</option>
        </select>
        <button class="btn" type="button" :disabled="devicesLoading" @click="reloadFromFirstPage">
          <AppIcon name="refresh" :size="13" :class="{ spin: devicesLoading }" />
          刷新
        </button>
      </div>

      <p v-if="devicesLoading && devices.length === 0" class="muted admin-hint">
        正在加载在线设备…
      </p>
      <p v-else-if="devicesError" class="muted admin-hint">{{ devicesError }}</p>
      <p v-else-if="devices.length === 0" class="muted admin-hint">当前没有在线的设备。</p>

      <template v-else>
        <div class="admin-table-wrap">
          <table class="admin-table admin-table-devices" style="min-width: 960px">
            <thead>
              <tr>
                <th>用户</th>
                <th>设备</th>
                <th>正在播放</th>
                <th>状态</th>
                <th>连接时间</th>
                <th>最后上报</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="device in devices" :key="deviceKey(device)">
                <td class="admin-cell-primary device-owner">
                  <span class="stack" style="gap: 0; min-width: 0">
                    <strong class="truncate">
                      {{ device.nickname || device.username || '未知用户' }}
                    </strong>
                    <span v-if="device.username" class="muted" style="font-size: 11.5px">
                      @{{ device.username }}
                    </span>
                  </span>
                </td>
                <td data-label="设备" class="device-main">
                  <div class="row" style="gap: 7px; min-width: 0">
                    <span class="admin-device-icon">
                      <AppIcon
                        :name="
                          device.kind === 'android'
                            ? 'phone'
                            : device.kind === 'windows' ||
                                device.kind === 'macos' ||
                                device.kind === 'linux'
                              ? 'laptop'
                              : 'device'
                        "
                        :size="14"
                      />
                    </span>
                    <span class="stack" style="gap: 0; min-width: 0">
                      <strong class="truncate">{{ device.name }}</strong>
                      <span class="muted" style="font-size: 11.5px">
                        {{ deviceKindText(device.kind) }}
                      </span>
                    </span>
                  </div>
                </td>
                <td data-label="正在播放" class="admin-cell-wide device-now">
                  <span v-if="device.track" class="stack" style="gap: 0; min-width: 0">
                    <strong class="truncate" style="max-width: 240px">{{ device.track }}</strong>
                    <span class="muted truncate" style="font-size: 11.5px; max-width: 240px">
                      {{ device.artists || '—' }}
                    </span>
                  </span>
                  <span v-else class="muted">空闲</span>
                </td>
                <td data-label="状态" class="device-state">
                  <span
                    class="tag"
                    :style="
                      device.playing ? 'color: var(--success)' : 'color: var(--text-mute)'
                    "
                  >
                    {{ device.playing ? '播放中' : '已暂停' }}
                  </span>
                </td>
                <td
                  data-label="连接时间"
                  class="muted device-connected"
                  style="white-space: nowrap"
                  :title="formatSessionTime(device.connectedAt)"
                >
                  {{ formatRelativeTime(device.connectedAt) }}
                </td>
                <td data-label="最后上报" class="muted device-reported" style="white-space: nowrap">
                  {{ device.lastReportAt ? formatRelativeTime(device.lastReportAt) : '—' }}
                </td>
                <td class="admin-cell-actions">
                  <button
                    class="btn btn-mini btn-danger"
                    type="button"
                    :disabled="kicking === deviceKey(device)"
                    @click="kickDevice(device)"
                  >
                    {{ kicking === deviceKey(device) ? '处理中…' : '断开' }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <div class="admin-page-meta">
            <span class="muted">
              共 {{ devicesTotal }} 条 · 第 {{ devicesPage }} / {{ pageCount }} 页
            </span>
            <label class="muted admin-page-size">
              每页
              <select
                class="input admin-select"
                :value="devicesLimit"
                :disabled="devicesLoading"
                @change="changeDevicesLimit"
              >
                <option v-for="size in ADMIN_PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
              </select>
            </label>
          </div>
          <div class="row" style="gap: 8px">
            <button
              class="btn btn-mini"
              type="button"
              :disabled="devicesPage <= 1 || devicesLoading"
              @click="goPage(devicesPage - 1)"
            >
              上一页
            </button>
            <button
              class="btn btn-mini"
              type="button"
              :disabled="devicesPage >= pageCount || devicesLoading"
              @click="goPage(devicesPage + 1)"
            >
              下一页
            </button>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.admin-device-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 26px;
  height: 26px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-strong);
  color: var(--text-soft);
}

/* 手机端卡片里设备图标是主角，放大一点。 */
@media (max-width: 720px) {
  .admin-device-icon {
    width: 36px;
    height: 36px;
    border-radius: 12px;
    background: rgba(var(--brand-rgb), 0.1);
    color: var(--brand-600);
  }
}
</style>
