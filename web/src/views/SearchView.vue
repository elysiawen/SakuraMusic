<script lang="ts">
import type { SearchResult } from '@/api/types';

/**
 * 搜索结果缓存，刻意放在模块作用域。
 * `<script setup>` 里声明的变量会随组件卸载一起销毁，而我们需要
 * 「搜索 → 进歌手页 → 返回」时结果还在：否则返回要重新请求一遍，
 * 列表闪一下才回来，App.vue 那边的滚动位置还原也就跟着抖动。
 */
const resultCache = new Map<string, SearchResult>();
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router';
import { libraryApi, musicApi } from '@/api';
// SearchResult 已在上面的普通 <script> 块里导入（两块共享同一模块作用域）
import {
  PLATFORM_COLOR,
  PLATFORM_LABEL,
  PLATFORMS,
  type Platform,
  type Playlist,
  type SearchType,
} from '@/api/types';
import AlbumCard from '@/components/AlbumCard.vue';
import AppIcon from '@/components/AppIcon.vue';
import ArtistCard from '@/components/ArtistCard.vue';
import PlaylistDialog from '@/components/PlaylistDialog.vue';
import EmptyState from '@/components/EmptyState.vue';
import PlaylistCard from '@/components/PlaylistCard.vue';
import TrackList from '@/components/TrackList.vue';
import { useToast } from '@/composables/useToast';
import { useLibraryStore } from '@/stores/library';
import { usePreferencesStore } from '@/stores/preferences';

const route = useRoute();
const router = useRouter();
const toast = useToast();
const library = useLibraryStore();
const preferences = usePreferencesStore();

const TABS: Array<{ value: SearchType; label: string }> = [
  { value: 'song', label: '单曲' },
  { value: 'artist', label: '歌手' },
  { value: 'album', label: '专辑' },
  { value: 'playlist', label: '歌单' },
];

const EMPTY_HINT: Record<SearchType, string> = {
  song: '换个关键词试试，或检查上游服务是否都在运行。',
  artist: '试试更完整的歌手名，或者切换平台再找找。',
  album: '试试「歌手 + 专辑名」这样的组合关键词。',
  playlist: '试试歌单常见的主题词，比如「日语 女声」。',
};

/** 启用的平台一变，缓存与请求都要跟着变（参数的写法也进缓存键）。 */
const platformSignature = computed(() => preferences.enabledPlatforms('search').join(','));

/** 左侧的平台维度：与右侧的「单曲/歌手/...」是两个独立的筛选轴。 */
type PlatformTab = Platform | 'all';

/** 设置里仍启用「搜索」能力的平台（平台总开关 + 能力开关都算）。 */
const enabledSearchPlatforms = computed<Platform[]>(() =>
  PLATFORMS.filter((platform) => preferences.isEnabled(platform, 'search')),
);

/** 只剩一个平台时没有切换的必要：左边改成一个静态的「当前平台」标识，不至于空着。 */
const soloPlatform = computed<Platform | null>(() =>
  enabledSearchPlatforms.value.length === 1 ? enabledSearchPlatforms.value[0] : null,
);

/** 两个平台都开着才需要页签；被关掉的不占位。 */
const platformTabs = computed<Array<{ id: PlatformTab; label: string }>>(() => [
  { id: 'all', label: '全部' },
  ...enabledSearchPlatforms.value.map((platform) => ({
    id: platform as PlatformTab,
    label: PLATFORM_LABEL[platform],
  })),
]);

const activePlatform = ref<PlatformTab>('all');

/**
 * 平台页签只决定这一轮检索取哪些平台，不越过设置里的平台开关：
 * 「全部」沿用 enabledParam；选中单平台时把它交给网关，但前提是它仍启用。
 */
function searchPlatforms(): string | undefined {
  const fallback = preferences.enabledParam('search');
  const picked = activePlatform.value;
  if (picked === 'all' || !preferences.isEnabled(picked, 'search')) return fallback;
  return picked;
}

const result = ref<SearchResult | null>(null);
const loading = ref(false);
const createOpen = ref(false);
const keyword = ref(String(route.query.q ?? ''));

const activeType = computed<SearchType>(() => {
  const value = String(route.query.type ?? '');
  return TABS.some((tab) => tab.value === value) ? (value as SearchType) : 'song';
});

const page = computed(() => {
  const value = Number(route.query.page ?? 1);
  return Number.isFinite(value) && value > 1 ? Math.floor(value) : 1;
});

const failedPlatforms = computed(() => (result.value?.platforms ?? []).filter((item) => !item.ok));

const labelOf = (type: SearchType): string =>
  TABS.find((tab) => tab.value === type)?.label ?? '内容';

/** 当前页签这一页的条数，用于标题与翻页按钮的可用性。 */
const currentCount = computed(() => {
  const current = result.value;
  if (!current) return 0;
  if (current.type === 'artist') return current.artists.length;
  if (current.type === 'album') return current.albums.length;
  if (current.type === 'playlist') return current.playlists.length;
  return current.items.length;
});

/** 快速连点页签时，只认最后一次请求的结果。 */
let requestToken = 0;

async function run(): Promise<void> {
  const token = ++requestToken;
  const query = keyword.value.trim();
  if (!query) {
    // token 已经作废了上一次请求，这里要自己收尾，别把 loading 留在 true。
    result.value = null;
    loading.value = false;
    return;
  }

  /*
   * 每种类型、每一页、每个平台各自缓存，来回切页签 / 返回上一页都不必重复请求。
   * 平台开关（signature）和页面内选中的平台都进键：否则「全部」与「只看网易云」
   * 会命中同一条缓存，切页签就看到旧数据。关键词留在键首，下面的前缀清理才不会误删。
   */
  const param = searchPlatforms();
  const key = `${query}|${activeType.value}|${page.value}|${platformSignature.value}|${param ?? 'all'}`;
  const cached = resultCache.get(key);
  if (cached) {
    /*
     * 命中缓存时不会再有请求回调来清 loading；而上一次请求已被新 token 作废，
     * 它的 finally 也不会动 loading。必须在这里自己收尾。
     */
    loading.value = false;
    result.value = cached;
    return;
  }

  loading.value = true;
  try {
    const data = await musicApi.search(query, activeType.value, page.value, 20, param);
    if (token !== requestToken) return;
    resultCache.set(key, data);
    result.value = data;
  } catch (error) {
    if (token !== requestToken) return;
    toast.error(error instanceof Error ? error.message : '搜索失败');
    result.value = null;
  } finally {
    if (token === requestToken) loading.value = false;
  }
}

watch(
  // 拼成字符串：q / type / page / 平台 任意一个变化都要重新取数，
  // 直接 watch 数组的话每次求值都是新引用，会多触发一轮。
  () =>
    `${route.query.q ?? ''}|${route.query.type ?? 'song'}|${route.query.page ?? 1}|${platformSignature.value}|${activePlatform.value}`,
  () => {
    const next = String(route.query.q ?? '');
    keyword.value = next;
    /*
     * 只作废「其它关键词」的缓存。整表清空的话，
     * 「搜索 → 进歌手页 → 返回」会把刚看过的结果丢掉、重新请求一遍。
     */
    for (const key of [...resultCache.keys()]) {
      if (!key.startsWith(`${next}|`)) resultCache.delete(key);
    }
    void run();
  },
  { immediate: true },
);

/**
 * 平台被关掉、或只剩一个平台不必再切时，选中态回落到「全部」。
 * 只改状态、不主动请求：activePlatform 已在上面的 watch 源里，开关变化也会触发它，
 * 两条路径合并成一次 run，不会双发。
 */
watch(enabledSearchPlatforms, (list) => {
  const picked = activePlatform.value;
  if (picked === 'all' || (list.length > 1 && list.includes(picked))) return;
  activePlatform.value = 'all';
  result.value = null;
  if (page.value > 1) syncQuery({ page: 1 });
});

function choosePlatform(next: PlatformTab): void {
  if (next === activePlatform.value) return;
  // 二次校验：没显示的平台不能被程序化触发绕过设置开关。
  if (next !== 'all' && !preferences.isEnabled(next, 'search')) return;
  activePlatform.value = next;
  result.value = null;
  if (page.value > 1) syncQuery({ page: 1 });
}

/**
 * 页签与页码写回 URL。用 replace 而不是 push：不往后退栈里塞条目，
 * 这样「点进详情页再返回」回到的就是带着正确页码的那一条历史记录。
 */
function syncQuery(next: { type?: SearchType; page?: number }): void {
  const query: LocationQueryRaw = { ...route.query };

  if (next.type !== undefined) {
    // song 是默认页签，不写进 URL，链接更干净
    if (next.type === 'song') delete query.type;
    else query.type = next.type;
    delete query.page; // 换页签回到第一页
  }

  if (next.page !== undefined) {
    if (next.page <= 1) delete query.page;
    else query.page = String(next.page);
  }

  void router.replace({ query });
}

function switchType(type: SearchType): void {
  if (type === activeType.value) return;
  syncQuery({ type });
}

function searchAgain(): void {
  const query = keyword.value.trim();
  if (!query) return;
  void router.push({ name: 'search', query: { q: query } });
}

function changePage(next: number): void {
  syncQuery({ page: next });
}

/** 在弹窗里确认名称后，把当前页的前 50 首写进去。 */
async function onPlaylistCreated(playlist: Playlist): Promise<void> {
  const current = result.value;
  if (!current || current.items.length === 0) return;
  const slice = current.items.slice(0, 50);
  try {
    for (const track of slice) {
      await libraryApi.addTrack(playlist.id, track);
    }
    await library.loadPlaylists();
    toast.success(`已把前 ${slice.length} 首存入「${playlist.name}」`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '批量收藏失败');
  }
}
</script>

<template>
  <div>
    <div class="between" style="padding: 4px 6px 14px">
      <div class="stack" style="gap: 2px">
        <h1 class="section-title">
          {{ result ? `“${result.keyword}” 的搜索结果` : '搜索' }}
        </h1>
        <span class="muted" style="font-size: 12.5px">
          {{
            result
              ? `${labelOf(result.type)} · 本页 ${currentCount} 条${result.type === 'song' ? '（已合并各平台的重复曲目）' : ''}`
              : '输入关键词后回车，将在已启用的平台同时搜索'
          }}
        </span>
      </div>
      <button
        v-if="result?.type === 'song' && result.items.length > 0"
        class="btn"
        type="button"
        @click="createOpen = true"
      >
        <AppIcon name="list-plus" :size="14" />
        存为歌单
      </button>
    </div>

    <!-- 平台维度在左、内容类型在右，两个轴各自独立；切换任一个都回第一页重查。 -->
    <div class="search-filter-bar">
      <!-- 只剩一个平台：左边留一个当前平台标识，不必摆一排没得切的页签。 -->
      <div
        v-if="soloPlatform"
        class="platform-solo"
        :title="`当前只启用了${PLATFORM_LABEL[soloPlatform as Platform]}的搜索`"
      >
        <span
          class="platform-dot"
          :style="{ background: PLATFORM_COLOR[soloPlatform as Platform] }"
        />
        <span>{{ PLATFORM_LABEL[soloPlatform as Platform] }}</span>
        <span class="platform-solo-hint">当前平台</span>
      </div>
      <div v-else class="row" style="gap: 6px">
        <button
          v-for="item in platformTabs"
          :key="item.id"
          class="chip"
          :class="{ 'is-active': activePlatform === item.id }"
          type="button"
          @click="choosePlatform(item.id)"
        >
          {{ item.label }}
        </button>
      </div>

      <div class="search-filter-right">
        <span v-if="loading" class="muted" style="font-size: 12px">正在搜索…</span>
        <div class="row" style="gap: 6px">
          <button
            v-for="tab in TABS"
            :key="tab.value"
            class="chip"
            :class="{ 'is-active': activeType === tab.value }"
            type="button"
            @click="switchType(tab.value)"
          >
            {{ tab.label }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="result" class="row" style="gap: 8px; padding: 0 6px 16px; flex-wrap: wrap">
      <span
        v-for="item in result.platforms"
        :key="item.platform"
        class="chip"
        :style="item.ok ? '' : 'color: var(--danger); border-color: rgba(224,69,58,.3)'"
        :title="item.error ?? ''"
      >
        {{ PLATFORM_LABEL[item.platform as Platform] }}
        {{ item.ok ? `命中 ${item.count} 条` : '搜索失败' }}
      </span>
      <span v-if="failedPlatforms.length > 0" class="muted" style="font-size: 12px">
        失败平台的错误：{{ failedPlatforms[0]?.error }}
      </span>
    </div>

    <div v-if="loading" class="stack" style="gap: 8px; padding: 0 6px">
      <div v-for="index in 8" :key="index" class="skeleton" />
    </div>

    <template v-else-if="result">
      <!-- 单曲：两个平台混排去重后的列表 -->
      <TrackList v-if="result.type === 'song' && result.items.length > 0" :tracks="result.items" />

      <!-- 歌手 -->
      <div
        v-else-if="result.type === 'artist' && result.artists.length > 0"
        class="grid-cards"
        style="padding: 0 6px"
      >
        <ArtistCard v-for="artist in result.artists" :key="artist.key" :artist="artist" />
      </div>

      <!-- 专辑 -->
      <div
        v-else-if="result.type === 'album' && result.albums.length > 0"
        class="grid-cards"
        style="padding: 0 6px"
      >
        <AlbumCard v-for="album in result.albums" :key="album.key" :album="album" />
      </div>

      <!-- 歌单（点击进入歌单详情，走与发现页相同的路由） -->
      <div
        v-else-if="result.type === 'playlist' && result.playlists.length > 0"
        class="grid-cards"
        style="padding: 0 6px"
      >
        <PlaylistCard
          v-for="item in result.playlists"
          :key="`${item.platform}:${item.id}`"
          :item="item"
          kind="playlist"
        />
      </div>

      <EmptyState
        v-else
        :title="`没有找到相关${labelOf(result.type)}`"
        :description="EMPTY_HINT[result.type]"
      />

      <div
        v-if="currentCount > 0"
        class="row"
        style="justify-content: center; gap: 10px; margin-top: 22px"
      >
        <button class="btn" type="button" :disabled="page === 1" @click="changePage(page - 1)">
          上一页
        </button>
        <span class="muted">第 {{ page }} 页</span>
        <button class="btn" type="button" :disabled="currentCount < 20" @click="changePage(page + 1)">
          下一页
        </button>
      </div>
    </template>

    <EmptyState v-else icon="search" title="开始搜索" description="试试输入歌手名、歌曲名或专辑名。">
      <div class="row" style="gap: 8px; margin-top: 6px">
        <input
          v-model="keyword"
          class="input"
          placeholder="歌曲 / 歌手 / 专辑"
          style="max-width: 260px"
          @keyup.enter="searchAgain"
        />
        <button class="btn btn-primary" type="button" @click="searchAgain">搜索</button>
      </div>
    </EmptyState>

    <PlaylistDialog
      :visible="createOpen"
      :default-name="result ? `${result.keyword} 的搜索结果` : ''"
      :hint="`将把当前页的前 ${Math.min(50, currentCount)} 首一起存入这个歌单。`"
      @close="createOpen = false"
      @created="onPlaylistCreated"
    />
  </div>
</template>

<style scoped>
/* ---------------- 平台 / 类型双轴筛选 ---------------- */

.search-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 6px 14px;
}

/* 右组：类型页签始终贴右；窄屏时整组换行。 */
.search-filter-right {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
}

/* 只剩一个平台时左边的静态标识：与 .chip 同款胶囊，但不做成可点按钮。 */
.platform-solo {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 13px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-strong);
  color: var(--text-soft);
  font-size: 12px;
  font-weight: 600;
}

.platform-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
}

.platform-solo-hint {
  color: var(--text-mute);
  font-size: 11px;
  font-weight: 400;
}

.skeleton {
  height: 56px;
  border-radius: var(--radius-sm);
  background: linear-gradient(90deg, var(--surface), var(--surface-strong), var(--surface));
  background-size: 200% 100%;
  animation: shimmer 1.4s ease-in-out infinite;
}

@keyframes shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}
</style>
