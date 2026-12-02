<script setup lang="ts">
import AppIcon from '@/components/AppIcon.vue';

/**
 * 管理后台各页面的统一页头。
 * 大标题、说明、图标和右侧动作槽都由页面自己决定，这里只负责样式。
 */
withDefaults(
  defineProps<{
    icon: string;
    title: string;
    description: string;
    tone?: 'overview' | 'users' | 'sessions' | 'devices' | 'shares';
  }>(),
  { tone: 'overview' },
);
</script>

<template>
  <header class="admin-hero">
    <div class="admin-hero-mark" :class="`is-${tone}`">
      <AppIcon :name="icon" :size="22" />
    </div>
    <div class="admin-hero-copy">
      <h1>{{ title }}</h1>
      <p>{{ description }}</p>
    </div>
    <div class="admin-hero-actions">
      <slot />
    </div>
  </header>
</template>

<style scoped>
.admin-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  margin-bottom: 20px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border);
}

.admin-hero-mark {
  display: grid;
  flex: none;
  place-items: center;
  width: 46px;
  height: 46px;
  border-radius: 15px;
  color: #fff;
  background: linear-gradient(135deg, var(--brand-400), var(--brand-600));
  box-shadow: 0 14px 26px -18px var(--brand-500);
}

.admin-hero-mark.is-users {
  background: linear-gradient(135deg, #5b9cf5, #3468d6);
  box-shadow: 0 14px 26px -18px #3468d6;
}

.admin-hero-mark.is-sessions {
  background: linear-gradient(135deg, #4fc7a4, #1f9d7a);
  box-shadow: 0 14px 26px -18px #1f9d7a;
}

.admin-hero-mark.is-devices {
  background: linear-gradient(135deg, #5ad0e8, #2b8fca);
  box-shadow: 0 14px 26px -18px #2b8fca;
}

.admin-hero-mark.is-shares {
  background: linear-gradient(135deg, #a98bfa, #7657e0);
  box-shadow: 0 14px 26px -18px #7657e0;
}

.admin-hero-copy {
  min-width: 0;
}

.admin-hero-copy h1 {
  margin: 0;
  font-size: 22px;
  letter-spacing: -0.01em;
  line-height: 1.25;
}

.admin-hero-copy p {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--text-soft);
}

.admin-hero-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.admin-hero-actions :slotted(.admin-hero-badge) {
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-soft);
  font-size: 12px;
  white-space: nowrap;
}

@media (max-width: 720px) {
  /*
   * 手机上改成两行网格：标题与右侧徽章 / 按钮同一行，
   * 说明自动落到第二行，不再把右侧内容挤到标题下方。
   */
  .admin-hero {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas:
      'mark title actions'
      'mark desc desc';
    align-items: center;
    row-gap: 3px;
    column-gap: 11px;
    margin-bottom: 16px;
    padding-bottom: 14px;
  }

  .admin-hero-mark {
    grid-area: mark;
    align-self: center;
    width: 40px;
    height: 40px;
    border-radius: 13px;
  }

  /* 让 h1 / p 直接成为网格项，才能把说明单独放第二行。 */
  .admin-hero-copy {
    display: contents;
  }

  .admin-hero-copy h1 {
    grid-area: title;
    min-width: 0;
    font-size: 19px;
  }

  .admin-hero-copy p {
    grid-area: desc;
    min-width: 0;
    font-size: 11.5px;
  }

  .admin-hero-actions {
    grid-area: actions;
    margin-left: 0;
    align-self: center;
  }
}
</style>
