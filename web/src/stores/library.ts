import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { libraryApi } from '@/api';
import type { Playlist, UnifiedTrack } from '@/api/types';

export const useLibraryStore = defineStore('library', () => {
  const playlists = ref<Playlist[]>([]);
  const favorites = ref<UnifiedTrack[]>([]);
  const favoriteKeys = ref<Set<string>>(new Set());
  const history = ref<UnifiedTrack[]>([]);
  const loading = ref(false);

  const isFavorite = (track: UnifiedTrack): boolean => favoriteKeys.value.has(track.key);

  async function loadPlaylists(): Promise<void> {
    playlists.value = (await libraryApi.listPlaylists()).items;
  }

  async function loadFavorites(): Promise<void> {
    const result = await libraryApi.listFavorites();
    favorites.value = result.items;
    favoriteKeys.value = new Set(result.keys);
  }

  async function loadHistory(): Promise<void> {
    history.value = (await libraryApi.listHistory()).items;
  }

  async function loadAll(): Promise<void> {
    loading.value = true;
    try {
      await Promise.all([loadPlaylists(), loadFavorites(), loadHistory()]);
    } finally {
      loading.value = false;
    }
  }

  async function toggleFavorite(track: UnifiedTrack): Promise<boolean> {
    const next = !isFavorite(track);
    await libraryApi.setFavorite(track, next);
    const keys = new Set(favoriteKeys.value);
    if (next) keys.add(track.key);
    else keys.delete(track.key);
    favoriteKeys.value = keys;
    if (next) favorites.value = [track, ...favorites.value];
    else favorites.value = favorites.value.filter((item) => item.key !== track.key);
    return next;
  }

  async function createPlaylist(name: string, description?: string): Promise<Playlist> {
    const result = await libraryApi.createPlaylist(name, description);
    playlists.value = [result.playlist, ...playlists.value];
    return result.playlist;
  }

  /*
   * 改歌单的名称与/或描述。
   * 两个字段走的是同一条 PATCH，所以合并成一个入口 —— 拆成两个函数的话，
   * 「一次同时改名称和描述」会变成两次请求，中途还可能只生效一半。
   */
  async function updatePlaylist(
    id: string,
    input: { name?: string; description?: string },
  ): Promise<void> {
    await libraryApi.updatePlaylist(id, input);
    playlists.value = playlists.value.map((item) => (item.id === id ? { ...item, ...input } : item));
  }

  async function deletePlaylist(id: string): Promise<void> {
    await libraryApi.deletePlaylist(id);
    playlists.value = playlists.value.filter((item) => item.id !== id);
  }

  async function addToPlaylist(id: string, track: UnifiedTrack): Promise<boolean> {
    const result = await libraryApi.addTrack(id, track);
    await loadPlaylists();
    return result.added;
  }

  async function removeFromPlaylist(id: string, track: UnifiedTrack): Promise<void> {
    const source = track.sources[0];
    if (!source) return;
    await libraryApi.removeTrack(id, source.platform, source.id);
  }

  async function recordPlay(track: UnifiedTrack): Promise<void> {
    try {
      await libraryApi.recordPlay(track);
      history.value = [track, ...history.value.filter((item) => item.key !== track.key)].slice(0, 300);
    } catch (error) {
      // 历史记录失败不影响播放，但**不能静默吞掉**：
      // 之前这里什么都不打，结果「放歌不进历史」这种问题只能靠用户反馈才发现。
      console.warn('[sakura] 记录播放历史失败:', error);
    }
  }

  async function clearHistory(): Promise<void> {
    await libraryApi.clearHistory();
    history.value = [];
  }

  const totalTracks = computed(() => playlists.value.reduce((sum, item) => sum + item.trackCount, 0));

  return {
    playlists,
    favorites,
    favoriteKeys,
    history,
    loading,
    totalTracks,
    isFavorite,
    loadPlaylists,
    loadFavorites,
    loadHistory,
    loadAll,
    toggleFavorite,
    createPlaylist,
    updatePlaylist,
    deletePlaylist,
    addToPlaylist,
    removeFromPlaylist,
    recordPlay,
    clearHistory,
  };
});
