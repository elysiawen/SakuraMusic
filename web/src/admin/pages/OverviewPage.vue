<script setup lang="ts">
import { computed, onActivated, ref } from 'vue';
import { adminApi } from '@/api';
import { PLATFORM_COLOR, PLATFORM_LABEL, type AdminOverview } from '@/api/types';
import AppIcon from '@/components/AppIcon.vue';
import AdminPageHeader from '@/admin/pages/AdminPageHeader.vue';
import {
  adminErrorMessage,
  credentialStatusColor,
  credentialStatusLabel,
} from '@/admin/shared';
import { formatTogetherDuration } from '@/utils/format';

const overview = ref<AdminOverview | null>(null);
const overviewLoading = ref(false);
const overviewError = ref('');

async function loadOverview(): Promise<void> {
  overviewLoading.value = true;
  overviewError.value = '';
  try {
    overview.value = await adminApi.overview();
  } catch (error) {
    overviewError.value = adminErrorMessage(error, '概览数据加载失败');
  } finally {
    overviewLoading.value = false;
  }
}

const statCards = computed(() => {
  const data = overview.value;
  if (!data) return [];
  return [
    { key: 'total', label: '总用户', value: String(data.users.total) },
    { key: 'admins', label: '管理员', value: String(data.users.admins) },
    { key: 'disabled', label: '已禁用', value: String(data.users.disabled) },
    { key: 'newToday', label: '今日新增', value: String(data.users.newToday) },
    { key: 'activeToday', label: '今日活跃', value: String(data.users.activeToday) },
    { key: 'sessions', label: '在线会话', value: String(data.sessions.active) },
    { key: 'playsToday', label: '今日播放', value: String(data.plays.today) },
    { key: 'playsWeek', label: '近 7 天播放', value: String(data.plays.week) },
    {
      key: 'together',
      label: '累计一起听时长',
      value: formatTogetherDuration(data.togetherSeconds),
    },
  ];
});

const platformPlayMax = computed(() =>
  Math.max(1, ...(overview.value?.platformPlays ?? []).map((item) => item.plays)),
);

/** 条形宽度按最大平台归一化；0 播放就没有条，其他至少留 4% 以免细成一条线。 */
function platformPlayWidth(plays: number): string {
  if (plays <= 0) return '0%';
  return `${Math.max(4, Math.round((plays / platformPlayMax.value) * 100))}%`;
}

/** 凭据健康度：按状态汇总，再逐平台列出明细。 */
const credentialTotals = computed(() => {
  const totals = new Map<string, number>();
  for (const item of overview.value?.credentials ?? []) {
    totals.set(item.status, (totals.get(item.status) ?? 0) + item.count);
  }
  return [...totals.entries()].map(([status, count]) => ({ status, count }));
});

onActivated(() => {
  void loadOverview();
});
</script>

<template>
  <div>
    <AdminPageHeader
      icon="sparkles"
      title="数据概览"
      description="全站账号、播放数据与凭据健康度一览"
      tone="overview"
    >
      <button class="btn btn-mini" type="button" :disabled="overviewLoading" @click="loadOverview">
        <AppIcon name="refresh" :size="12" :class="{ spin: overviewLoading }" />
        刷新
      </button>
    </AdminPageHeader>

    <section class="admin-section">
      <p v-if="overviewLoading && !overview" class="muted admin-hint">正在加载概览…</p>
      <p v-else-if="overviewError" class="muted admin-hint">{{ overviewError }}</p>

      <template v-else-if="overview">
        <div class="stat-grid">
          <div v-for="card in statCards" :key="card.key" class="stat-card">
            <span class="muted">{{ card.label }}</span>
            <strong>{{ card.value }}</strong>
          </div>
        </div>

        <div class="admin-columns">
          <div class="admin-block">
            <h3 class="admin-block-title">平台播放分布</h3>
            <p v-if="overview.platformPlays.length === 0" class="muted admin-hint-small">
              暂无播放数据。
            </p>
            <ul v-else class="bar-list">
              <li v-for="item in overview.platformPlays" :key="item.platform" class="bar-row">
                <span class="bar-label">{{ PLATFORM_LABEL[item.platform] }}</span>
                <span class="bar-track">
                  <span
                    class="bar-fill"
                    :style="{
                      width: platformPlayWidth(item.plays),
                      background: PLATFORM_COLOR[item.platform],
                    }"
                  />
                </span>
                <span class="bar-value">{{ item.plays }}</span>
              </li>
            </ul>
          </div>

          <div class="admin-block">
            <h3 class="admin-block-title">凭据健康度</h3>
            <p v-if="overview.credentials.length === 0" class="muted admin-hint-small">
              暂无已保存的平台凭据。
            </p>
            <template v-else>
              <div class="row" style="gap: 6px; flex-wrap: wrap; margin-bottom: 10px">
                <span
                  v-for="total in credentialTotals"
                  :key="total.status"
                  class="tag"
                  :style="{ color: credentialStatusColor(total.status) }"
                >
                  {{ credentialStatusLabel(total.status) }} {{ total.count }}
                </span>
              </div>
              <ul class="bar-list">
                <li
                  v-for="item in overview.credentials"
                  :key="`${item.platform}-${item.status}`"
                  class="bar-row"
                >
                  <span class="bar-label">{{ PLATFORM_LABEL[item.platform] }}</span>
                  <span class="muted" style="flex: 1">
                    {{ credentialStatusLabel(item.status) }}
                  </span>
                  <span class="bar-value">{{ item.count }}</span>
                </li>
              </ul>
            </template>
          </div>
        </div>

        <div class="admin-block">
          <h3 class="admin-block-title">近 7 天热门歌曲</h3>
          <div class="admin-table-wrap">
            <table class="admin-table admin-table-hot" style="min-width: 560px">
              <thead>
                <tr>
                  <th style="width: 48px">#</th>
                  <th>歌曲</th>
                  <th>歌手</th>
                  <th>平台</th>
                  <th style="text-align: right">播放</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="overview.topTracks.length === 0">
                  <td colspan="5" class="admin-empty-row">近 7 天还没有播放记录。</td>
                </tr>
                <tr
                  v-for="(track, index) in overview.topTracks"
                  :key="`${track.platform}-${track.trackId}`"
                >
                  <td class="muted admin-cell-index">{{ index + 1 }}</td>
                  <td class="truncate admin-cell-primary" style="max-width: 240px">
                    {{ track.title }}
                  </td>
                  <td class="muted truncate" style="max-width: 200px" data-label="歌手">
                    {{ track.artists }}
                  </td>
                  <td data-label="平台">
                    <span class="tag" :style="{ color: PLATFORM_COLOR[track.platform] }">
                      {{ PLATFORM_LABEL[track.platform] }}
                    </span>
                  </td>
                  <td
                    style="text-align: right; font-variant-numeric: tabular-nums"
                    data-label="播放"
                  >
                    {{ track.plays }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
  margin-bottom: 20px;
}

.stat-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow: hidden;
  padding: 14px 16px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: linear-gradient(160deg, var(--surface), var(--surface-strong));
  box-shadow: var(--shadow-sm);
  transition:
    transform 0.18s ease,
    border-color 0.18s ease,
    box-shadow 0.18s ease;
}

.stat-card::after {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
  background: linear-gradient(var(--brand-400), var(--brand-600));
  opacity: 0.7;
}

.stat-card:hover {
  transform: translateY(-1px);
  border-color: var(--brand-300);
  box-shadow: var(--shadow-md);
}

.stat-card span {
  font-size: 12px;
}

.stat-card strong {
  font-size: 22px;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}

.admin-columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 16px;
  margin-bottom: 16px;
}

.admin-block {
  padding: 14px 16px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
}

.admin-block-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  margin-bottom: 10px;
}

.admin-block-title::before {
  content: '';
  width: 3px;
  height: 12px;
  border-radius: 999px;
  background: linear-gradient(var(--brand-400), var(--brand-600));
}

.bar-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.bar-row {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 12.5px;
}

.bar-label {
  flex: none;
  width: 64px;
  color: var(--text-soft);
}

.bar-track {
  flex: 1;
  height: 8px;
  border-radius: 999px;
  background: var(--surface-strong);
  overflow: hidden;
}

.bar-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  transition: width 0.3s ease;
}

.bar-value {
  flex: none;
  width: 54px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

@media (max-width: 720px) {
  .stat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .stat-card {
    padding: 12px 13px;
  }

  .stat-card strong {
    font-size: 19px;
  }

  .admin-columns {
    grid-template-columns: 1fr;
  }

  .bar-label {
    width: 52px;
  }

  .bar-value {
    width: 44px;
  }
}
</style>
