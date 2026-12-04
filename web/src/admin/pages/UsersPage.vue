<script setup lang="ts">
import { computed, onActivated, onUnmounted, reactive, ref } from 'vue';
import { adminApi } from '@/api';
import {
  PLATFORM_COLOR,
  PLATFORM_LABEL,
  type AdminRole,
  type AdminUser,
  type AdminUserDetail,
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
  formatDate,
} from '@/admin/shared';
import { useConfirm } from '@/composables/useConfirm';
import { useToast } from '@/composables/useToast';
import {
  avatarGradient,
  formatRelativeTime,
  formatSessionTime,
} from '@/utils/format';

const props = defineProps<{ currentUserId?: string }>();
const emit = defineEmits<{ (event: 'profile-updated'): void }>();

const toast = useToast();
const confirm = useConfirm();

/* ------------------------------ 列表 ------------------------------ */

const users = ref<AdminUser[]>([]);
const usersTotal = ref(0);
const usersPage = ref(1);
const usersLoading = ref(false);
const usersError = ref('');
const filters = reactive({ query: '', role: '', status: '' });
const usersLimit = ref(ADMIN_DEFAULT_PAGE_SIZE);

const usersPageCount = computed(() => Math.max(1, Math.ceil(usersTotal.value / usersLimit.value)));

function isSelf(user: AdminUser): boolean {
  return Boolean(props.currentUserId) && props.currentUserId === user.id;
}

async function loadUsers(): Promise<void> {
  usersLoading.value = true;
  usersError.value = '';
  try {
    const result = await adminApi.users({
      query: filters.query.trim() || undefined,
      role: filters.role || undefined,
      status: filters.status || undefined,
      page: usersPage.value,
      limit: usersLimit.value,
    });
    users.value = result.items;
    usersTotal.value = result.total;
  } catch (error) {
    usersError.value = adminErrorMessage(error, '用户列表加载失败');
  } finally {
    usersLoading.value = false;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;

function onSearchInput(): void {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    usersPage.value = 1;
    void loadUsers();
  }, 320);
}

function reloadUsersFromFirstPage(): void {
  usersPage.value = 1;
  void loadUsers();
}

function goUsersPage(page: number): void {
  if (usersLoading.value || page < 1 || page > usersPageCount.value) return;
  usersPage.value = page;
  void loadUsers();
}

/** 切换每页条数：页码回到第一页，避免落在已不存在的页上。 */
function changeUsersLimit(event: Event): void {
  usersLimit.value = Number((event.target as HTMLSelectElement).value);
  usersPage.value = 1;
  void loadUsers();
}

onUnmounted(() => clearTimeout(searchTimer));
onActivated(() => void loadUsers());

/* ------------------------------ 详情 ------------------------------ */

const detailId = ref<string | null>(null);
const detail = ref<AdminUserDetail | null>(null);
const detailLoading = ref(false);
const detailError = ref('');

async function loadDetail(id: string): Promise<void> {
  detailLoading.value = true;
  detailError.value = '';
  try {
    const result = await adminApi.userDetail(id);
    // 连点两个用户时，先发出的请求可能后返回：只认当前选中的那一个。
    if (detailId.value !== id) return;
    detail.value = result;
  } catch (error) {
    if (detailId.value !== id) return;
    detailError.value = adminErrorMessage(error, '用户详情加载失败');
  } finally {
    if (detailId.value === id) detailLoading.value = false;
  }
}

function openDetail(user: AdminUser): void {
  detailId.value = user.id;
  detail.value = null;
  void loadDetail(user.id);
}

function closeDetail(): void {
  detailId.value = null;
  detail.value = null;
  detailError.value = '';
  detailLoading.value = false;
}

/**
 * 处置成功后刷新列表；如果详情弹窗正开着同一个用户，一并刷新；
 * 用户被删掉（列表里已经找不到）时直接关掉弹窗。
 */
async function refreshAfterUserChange(): Promise<void> {
  await loadUsers();
  const current = detailId.value;
  if (!current) return;
  if (!users.value.some((user) => user.id === current)) {
    closeDetail();
    return;
  }
  await loadDetail(current);
}

/* ------------------------------ 编辑 ------------------------------ */

const editing = ref<AdminUser | null>(null);
const editNickname = ref('');
const editRole = ref<AdminRole>('user');
const editDisabled = ref(false);
const editPassword = ref('');
const editSaving = ref(false);
const editDeleting = ref(false);

/** 自己的账号只允许改昵称：角色 / 状态 / 密码 / 删除都走账户中心。 */
const editingSelf = computed(() => (editing.value ? isSelf(editing.value) : false));

function openEdit(user: AdminUser): void {
  editing.value = user;
  editNickname.value = user.nickname;
  editRole.value = user.role === 'admin' ? 'admin' : 'user';
  editDisabled.value = Boolean(user.disabledAt);
  editPassword.value = '';
}

function closeEdit(): void {
  if (editSaving.value || editDeleting.value) return;
  editing.value = null;
  editPassword.value = '';
}

async function saveEdit(): Promise<void> {
  const target = editing.value;
  if (!target || editSaving.value || editDeleting.value) return;

  const nickname = editNickname.value.trim();
  if (!nickname) {
    toast.error('昵称不能为空');
    return;
  }
  if (nickname.length > 32) {
    toast.error('昵称最多 32 位');
    return;
  }
  const self = isSelf(target);
  if (!self && editPassword.value && editPassword.value.length < 8) {
    toast.error('新密码至少 8 位');
    return;
  }

  // 禁用会立刻踢下线并撤销其借出的共享，动手前让管理员再确认一次。
  if (!self && editDisabled.value && !target.disabledAt) {
    const ok = await confirm.ask({
      title: '禁用账号',
      message: `禁用后 ${displayName(target)} 将无法登录，已有的登录态会被立即吊销，其借出的会员共享也会一并撤销。`,
      confirmLabel: '禁用并保存',
      danger: true,
    });
    if (!ok) return;
  }

  editSaving.value = true;
  try {
    await adminApi.updateUser(
      target.id,
      self
        ? { nickname }
        : { nickname, role: editRole.value, disabled: editDisabled.value },
    );
    if (!self && editPassword.value) {
      await adminApi.resetPassword(target.id, editPassword.value);
    }

    const disabling = !self && editDisabled.value && !target.disabledAt;
    if (self) {
      toast.success('昵称已更新');
      emit('profile-updated');
    } else if (disabling) toast.success('用户信息已保存，账号已禁用并强制下线');
    else if (editPassword.value) toast.success('用户信息已保存，密码已重置并强制下线');
    else toast.success('用户信息已保存');

    editing.value = null;
    editPassword.value = '';
    await refreshAfterUserChange();
  } catch (error) {
    toast.error(adminErrorMessage(error, '保存失败'));
  } finally {
    editSaving.value = false;
  }
}

async function deleteEditing(): Promise<void> {
  const target = editing.value;
  if (!target || editDeleting.value || editSaving.value) return;
  if (isSelf(target)) {
    toast.error('不能删除自己的账号');
    return;
  }
  const ok = await confirm.ask({
    title: '删除用户',
    message: `将永久删除 ${displayName(target)}（@${target.username}）及其全部数据：歌单、收藏、播放历史、第三方账号绑定与共享关系。此操作不可恢复。`,
    confirmLabel: '删除',
    danger: true,
  });
  if (!ok) return;

  editDeleting.value = true;
  try {
    await adminApi.deleteUser(target.id);
    toast.success('用户已删除');
    editing.value = null;
    if (detailId.value === target.id) closeDetail();
    await refreshAfterUserChange();
  } catch (error) {
    toast.error(adminErrorMessage(error, '删除失败'));
  } finally {
    editDeleting.value = false;
  }
}
</script>

<template>
  <div>
    <AdminPageHeader
      icon="users"
      title="用户管理"
      description="搜索账号，调整昵称、角色与状态"
      tone="users"
    >
      <span class="admin-hero-badge">共 {{ usersTotal }} 位用户</span>
    </AdminPageHeader>

    <section class="admin-section">
      <div class="admin-filters">
        <input
          v-model="filters.query"
          class="input admin-search"
          type="search"
          placeholder="搜索用户名或昵称"
          @input="onSearchInput"
          @keyup.enter="reloadUsersFromFirstPage"
        />
        <select v-model="filters.role" class="input admin-select" @change="reloadUsersFromFirstPage">
          <option value="">全部角色</option>
          <option value="admin">管理员</option>
          <option value="user">普通用户</option>
        </select>
        <select
          v-model="filters.status"
          class="input admin-select"
          @change="reloadUsersFromFirstPage"
        >
          <option value="">全部状态</option>
          <option value="active">正常</option>
          <option value="disabled">已禁用</option>
        </select>
        <button class="btn" type="button" :disabled="usersLoading" @click="reloadUsersFromFirstPage">
          <AppIcon name="refresh" :size="13" :class="{ spin: usersLoading }" />
          刷新
        </button>
      </div>

      <p v-if="usersLoading && users.length === 0" class="muted admin-hint">正在加载用户…</p>
      <p v-else-if="usersError" class="muted admin-hint">{{ usersError }}</p>
      <p v-else-if="users.length === 0" class="muted admin-hint">没有匹配的用户。</p>

      <template v-else>
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>用户</th>
                <th>角色</th>
                <th>状态</th>
                <th style="text-align: right">播放</th>
                <th style="text-align: right">收藏</th>
                <th style="text-align: right">歌单</th>
                <th style="text-align: right">会话</th>
                <th>最近播放</th>
                <th>注册时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="user in users"
                :key="user.id"
                class="admin-user-row"
                @click="openDetail(user)"
              >
                <td class="admin-cell-primary">
                  <div class="row" style="gap: 9px; min-width: 0">
                    <span
                      class="avatar"
                      :style="{ background: avatarGradient(user.nickname || user.username) }"
                    >
                      <img v-if="user.avatar" :src="user.avatar" alt="" />
                      <template v-else>{{ (user.nickname || user.username).slice(0, 1) }}</template>
                    </span>
                    <span class="stack" style="gap: 0; min-width: 0">
                      <strong class="truncate">{{ displayName(user) }}</strong>
                      <span class="muted truncate" style="font-size: 11.5px">
                        @{{ user.username }}<template v-if="isSelf(user)"> · 本人</template>
                      </span>
                    </span>
                  </div>
                </td>
                <td data-label="角色">
                  <span
                    class="tag"
                    :style="
                      user.role === 'admin'
                        ? 'color: var(--brand-600)'
                        : 'color: var(--text-mute)'
                    "
                  >
                    {{ user.role === 'admin' ? '管理员' : '普通用户' }}
                  </span>
                </td>
                <td data-label="状态">
                  <span
                    class="tag"
                    :style="user.disabledAt ? 'color: var(--danger)' : 'color: var(--success)'"
                  >
                    {{ user.disabledAt ? '已禁用' : '正常' }}
                  </span>
                </td>
                <td
                  data-label="播放"
                  class="admin-cell-metric"
                  style="text-align: right; font-variant-numeric: tabular-nums"
                >
                  {{ user.plays }}
                </td>
                <td
                  data-label="收藏"
                  class="admin-cell-metric"
                  style="text-align: right; font-variant-numeric: tabular-nums"
                >
                  {{ user.favorites }}
                </td>
                <td
                  data-label="歌单"
                  class="admin-cell-metric"
                  style="text-align: right; font-variant-numeric: tabular-nums"
                >
                  {{ user.playlists }}
                </td>
                <td
                  data-label="会话"
                  class="admin-cell-metric"
                  style="text-align: right; font-variant-numeric: tabular-nums"
                >
                  {{ user.sessions }}
                </td>
                <td data-label="最近播放" class="muted" style="white-space: nowrap">
                  {{ user.lastPlayedAt ? formatRelativeTime(user.lastPlayedAt) : '—' }}
                </td>
                <td data-label="注册时间" class="muted" style="white-space: nowrap">
                  {{ formatDate(user.createdAt) }}
                </td>
                <td class="admin-cell-actions">
                  <div class="admin-actions" @click.stop>
                    <button class="btn btn-mini" type="button" @click="openEdit(user)">
                      编辑
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="admin-pagination">
          <div class="admin-page-meta">
            <span class="muted">
              共 {{ usersTotal }} 条 · 第 {{ usersPage }} / {{ usersPageCount }} 页
            </span>
            <label class="muted admin-page-size">
              每页
              <select
                class="input admin-select"
                :value="usersLimit"
                :disabled="usersLoading"
                @change="changeUsersLimit"
              >
                <option v-for="size in ADMIN_PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
              </select>
            </label>
          </div>
          <div class="row" style="gap: 8px">
            <button
              class="btn btn-mini"
              type="button"
              :disabled="usersPage <= 1 || usersLoading"
              @click="goUsersPage(usersPage - 1)"
            >
              上一页
            </button>
            <button
              class="btn btn-mini"
              type="button"
              :disabled="usersPage >= usersPageCount || usersLoading"
              @click="goUsersPage(usersPage + 1)"
            >
              下一页
            </button>
          </div>
        </div>
      </template>
    </section>

    <!-- 用户详情：标题栏固定，正文单独滚动 -->
    <Teleport to="body">
      <div v-if="detailId" class="modal-mask" @click.self="closeDetail">
        <div class="modal admin-modal">
          <div class="admin-modal-head between">
            <h3 class="modal-title">用户详情</h3>
            <button class="icon-btn" type="button" @click="closeDetail">
              <AppIcon name="close" :size="18" />
            </button>
          </div>

          <div class="admin-modal-body">
            <p v-if="detailLoading" class="muted admin-hint">正在读取…</p>
            <p v-else-if="detailError" class="muted admin-hint">{{ detailError }}</p>

            <template v-else-if="detail">
              <div class="admin-detail-head">
                <span
                  class="avatar"
                  :style="{
                    width: '52px',
                    height: '52px',
                    fontSize: '20px',
                    background: avatarGradient(detail.user.nickname || detail.user.username),
                  }"
                >
                  <img v-if="detail.user.avatar" :src="detail.user.avatar" alt="" />
                  <template v-else>
                    {{ (detail.user.nickname || detail.user.username).slice(0, 1) }}
                  </template>
                </span>
                <div class="stack" style="gap: 3px; min-width: 0; flex: 1">
                  <strong class="truncate">{{ displayName(detail.user) }}</strong>
                  <span class="muted" style="font-size: 12px">
                    @{{ detail.user.username }} · 注册于 {{ formatDate(detail.user.createdAt) }}
                  </span>
                  <div class="row" style="gap: 6px; flex-wrap: wrap">
                    <span
                      class="tag"
                      :style="
                        detail.user.role === 'admin'
                          ? 'color: var(--brand-600)'
                          : 'color: var(--text-mute)'
                      "
                    >
                      {{ detail.user.role === 'admin' ? '管理员' : '普通用户' }}
                    </span>
                    <span
                      class="tag"
                      :style="
                        detail.user.disabledAt ? 'color: var(--danger)' : 'color: var(--success)'
                      "
                    >
                      {{ detail.user.disabledAt ? '已禁用' : '正常' }}
                    </span>
                    <span class="muted" style="font-size: 11.5px">
                      播放 {{ detail.user.plays }} · 收藏 {{ detail.user.favorites }} · 歌单
                      {{ detail.user.playlists }} · 会话 {{ detail.user.sessions }}
                    </span>
                  </div>
                </div>
              </div>

              <div class="admin-detail-section">
                <h4>凭据状态</h4>
                <p v-if="detail.credentials.length === 0" class="muted admin-hint-small">
                  未绑定任何平台账号。
                </p>
                <ul v-else class="admin-detail-list">
                  <li
                    v-for="cred in detail.credentials"
                    :key="cred.platform"
                    class="admin-detail-row"
                  >
                    <span class="row" style="gap: 7px">
                      <strong>{{ PLATFORM_LABEL[cred.platform] }}</strong>
                      <span class="tag" :style="{ color: credentialStatusColor(cred.status) }">
                        {{ credentialStatusLabel(cred.status) }}
                      </span>
                    </span>
                    <span class="muted admin-detail-meta">
                      检查于
                      {{ cred.lastCheckedAt ? formatSessionTime(cred.lastCheckedAt) : '未检查' }}
                      <template v-if="cred.lastError"> · {{ cred.lastError }}</template>
                    </span>
                  </li>
                </ul>
              </div>

              <div class="admin-detail-section">
                <h4>分享出去（{{ detail.outgoing.length }}）</h4>
                <p v-if="detail.outgoing.length === 0" class="muted admin-hint-small">
                  没有正在借出的会员。
                </p>
                <ul v-else class="admin-detail-list">
                  <li v-for="edge in detail.outgoing" :key="edge.id" class="admin-detail-row">
                    <span class="row" style="gap: 7px; min-width: 0">
                      <strong class="truncate">{{ displayName(edge.user) }}</strong>
                      <span class="tag" :style="{ color: PLATFORM_COLOR[edge.platform] }">
                        {{ PLATFORM_LABEL[edge.platform] }}
                      </span>
                    </span>
                    <span class="muted admin-detail-meta">
                      {{ formatRelativeTime(edge.createdAt) }}领取
                    </span>
                  </li>
                </ul>
              </div>

              <div class="admin-detail-section">
                <h4>正在借用（{{ detail.incoming.length }}）</h4>
                <p v-if="detail.incoming.length === 0" class="muted admin-hint-small">
                  没有正在借入的会员。
                </p>
                <ul v-else class="admin-detail-list">
                  <li v-for="edge in detail.incoming" :key="edge.id" class="admin-detail-row">
                    <span class="row" style="gap: 7px; min-width: 0">
                      <strong class="truncate">{{ displayName(edge.user) }}</strong>
                      <span class="tag" :style="{ color: PLATFORM_COLOR[edge.platform] }">
                        {{ PLATFORM_LABEL[edge.platform] }}
                      </span>
                    </span>
                    <span class="muted admin-detail-meta">
                      {{ formatRelativeTime(edge.createdAt) }}领取
                    </span>
                  </li>
                </ul>
              </div>

              <div class="admin-detail-section">
                <h4>最近播放</h4>
                <p v-if="detail.recentPlays.length === 0" class="muted admin-hint-small">
                  还没有播放记录。
                </p>
                <ul v-else class="admin-detail-list">
                  <li
                    v-for="(play, index) in detail.recentPlays"
                    :key="`${play.playedAt}-${index}`"
                    class="admin-detail-row"
                  >
                    <span class="stack" style="gap: 1px; min-width: 0; flex: 1">
                      <strong class="truncate">{{ play.title }}</strong>
                      <span class="muted truncate" style="font-size: 11.5px">
                        {{ play.artists }}
                      </span>
                    </span>
                    <span class="muted admin-detail-meta">
                      {{ PLATFORM_LABEL[play.platform] }} · {{ formatRelativeTime(play.playedAt) }}
                    </span>
                  </li>
                </ul>
              </div>
            </template>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 编辑用户：标题栏与底部操作固定，表单单独滚动 -->
    <Teleport to="body">
      <div v-if="editing" class="modal-mask" @click.self="closeEdit">
        <div class="modal admin-modal">
          <div class="admin-modal-head between">
            <h3 class="modal-title">编辑用户</h3>
            <button class="icon-btn" type="button" @click="closeEdit">
              <AppIcon name="close" :size="18" />
            </button>
          </div>

          <div class="admin-modal-body">
            <div class="admin-edit-identity">
              <span
                class="avatar"
                :style="{ background: avatarGradient(editing.nickname || editing.username) }"
              >
                <img v-if="editing.avatar" :src="editing.avatar" alt="" />
                <template v-else>
                  {{ (editing.nickname || editing.username).slice(0, 1) }}
                </template>
              </span>
              <div class="stack" style="gap: 2px; min-width: 0">
                <strong class="truncate">{{ editing.nickname }}</strong>
                <span class="muted truncate" style="font-size: 12px">
                  @{{ editing.username }}<template v-if="editingSelf"> · 本人</template>
                </span>
              </div>
            </div>

            <div class="admin-edit-grid">
              <label class="admin-field">
                <span>昵称</span>
                <input v-model="editNickname" class="input" maxlength="32" placeholder="1-32 位" />
              </label>

              <label class="admin-field">
                <span>角色</span>
                <select v-model="editRole" class="input" :disabled="editingSelf">
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              </label>

              <label class="admin-field">
                <span>账号状态</span>
                <select v-model="editDisabled" class="input" :disabled="editingSelf">
                  <option :value="false">正常</option>
                  <option :value="true">已禁用</option>
                </select>
              </label>

              <label class="admin-field">
                <span>重置密码</span>
                <input
                  v-model="editPassword"
                  class="input"
                  type="password"
                  autocomplete="new-password"
                  :disabled="editingSelf"
                  placeholder="留空则不修改"
                />
              </label>
            </div>

            <p class="admin-edit-note muted">
              <template v-if="editingSelf">
                自己的角色、状态与密码请到账户中心修改；这里只能改昵称。
              </template>
              <template v-else>
                禁用会立即吊销该用户的全部会话、撤销其借出的会员共享；重置密码同样会强制下线。
              </template>
            </p>
          </div>

          <div class="admin-edit-footer admin-modal-foot">
            <button
              class="btn btn-danger"
              type="button"
              :disabled="editingSelf || editSaving || editDeleting"
              :title="editingSelf ? '不能删除自己的账号' : ''"
              @click="deleteEditing"
            >
              {{ editDeleting ? '删除中…' : '删除用户' }}
            </button>
            <div class="row" style="gap: 8px; margin-left: auto">
              <button
                class="btn"
                type="button"
                :disabled="editSaving || editDeleting"
                @click="closeEdit"
              >
                取消
              </button>
              <button
                class="btn btn-primary"
                type="button"
                :disabled="editSaving || editDeleting || !editNickname.trim()"
                @click="saveEdit"
              >
                {{ editSaving ? '保存中…' : '保存' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.admin-edit-identity {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 0 14px;
  border-bottom: 1px solid var(--border);
}

.admin-edit-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 14px;
}

.admin-edit-note {
  margin: 12px 0 0;
  font-size: 12px;
  line-height: 1.7;
}

.admin-edit-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

@media (max-width: 720px) {
  .admin-edit-grid {
    grid-template-columns: 1fr;
  }

  /* 手机上三个按钮排一行：删除在左，取消 / 保存在右。 */
  .admin-edit-footer {
    flex-wrap: nowrap;
    gap: 8px;
  }

  .admin-edit-footer .btn {
    flex: none;
    padding: 8px 14px;
    font-size: 12.5px;
  }
}
</style>
