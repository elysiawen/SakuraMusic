import { ref } from 'vue';
import { apiRequest } from '@/api/client';

export interface ClientDownload {
  label: string;
  icon: string;
  client: 'desktop' | 'android';
  href: string;
}

interface DownloadsPayload {
  desktop: { name: string; url: string; tag: string } | null;
  android: { name: string; url: string; tag: string } | null;
}

/**
 * 客户端安装包入口。
 *
 * 桌面端产物名里带构建日期，没法写死 href；由网关代为查询最新 Release 的资产，
 * 网页端只访问自己的接口（国内直连 GitHub API 不稳定）。查询失败就退回 Releases 页。
 *
 * 结果放在模块作用域：侧栏与手机端首页横幅共用同一份，只请求一次。
 */
const downloads = ref<ClientDownload[]>([
  {
    label: '桌面客户端',
    icon: 'laptop',
    client: 'desktop',
    href: 'https://github.com/elysiawen/SakuraMusic-Desktop-Client/releases',
  },
  {
    label: '安卓客户端',
    icon: 'phone',
    client: 'android',
    href: 'https://github.com/elysiawen/SakuraMusic-Andriod-Client/releases',
  },
]);

let resolved = false;
let inflight: Promise<void> | null = null;

/** 拉取最新安装包地址；并发调用合并成一次请求。 */
export function useClientDownloads() {
  function load(): Promise<void> {
    if (resolved) return Promise.resolve();
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const payload = await apiRequest<DownloadsPayload>('/api/downloads');
        for (const item of downloads.value) {
          const asset = payload[item.client];
          if (asset?.url) item.href = asset.url;
        }
        resolved = true;
      } catch {
        // 网关查询失败时保持 Releases 页兜底，不打扰用户。
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return { downloads, load };
}
