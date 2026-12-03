import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { credentialApi } from '@/api';
import { PLATFORMS, type AccountProfile, type Platform, type ServerCredential } from '@/api/types';

export const useCredentialStore = defineStore('credential', () => {
  const serverItems = ref<ServerCredential[]>([]);
  const loading = ref(false);

  const boundPlatforms = computed<Platform[]>(() =>
    PLATFORMS.filter((platform) => serverItems.value.some((item) => item.platform === platform)),
  );

  const isBound = (platform: Platform): boolean =>
    serverItems.value.some((item) => item.platform === platform);

  const profileOf = (platform: Platform): AccountProfile | null => {
    return serverItems.value.find((item) => item.platform === platform)?.profile ?? null;
  };

  async function refreshLists(): Promise<void> {
    loading.value = true;
    try {
      const server = await credentialApi
        .listServer()
        .catch(() => ({ items: [] as ServerCredential[] }));
      serverItems.value = server.items;
    } finally {
      loading.value = false;
    }
  }

  async function unbind(platform: Platform): Promise<void> {
    await credentialApi.unbind(platform);
    await refreshLists();
  }

  return {
    serverItems,
    loading,
    boundPlatforms,
    isBound,
    profileOf,
    refreshLists,
    unbind,
  };
});
