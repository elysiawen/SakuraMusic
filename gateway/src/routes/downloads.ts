import type { FastifyInstance } from 'fastify';
import { config } from '../config';

/**
 * 客户端最新版安装包查询。
 *
 * 桌面端的产物名里带构建日期（`Sakura.Music.Setup.20261203-x64.exe`），
 * 「最新版直链」没法写死；让浏览器直接调 GitHub API 在国内也不稳。
 * 这里由网关查一次、缓存结果，网页端只访问自己的接口。
 */

const DESKTOP_REPO = 'elysiawen/SakuraMusic-Desktop-Client';
const ANDROID_REPO = 'elysiawen/SakuraMusic-Andriod-Client';

/** 只取 Windows x64 安装包：便携版、arm64、blockmap 都不要。 */
const DESKTOP_ASSET = /Setup.*x64\.exe$/i;
const ANDROID_ASSET = /\.apk$/i;

/** 查询结果缓存时间：避免每次页面加载都打 GitHub API（未认证只有 60 次/小时）。 */
const CACHE_TTL_MS = 10 * 60_000;

/** 两个仓库都没查到时只缓存 1 分钟，给网络抖动留一次快速重试的机会。 */
const FAILURE_RETRY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

interface DownloadAsset {
  /** 资产原始文件名，便于前端展示与排查。 */
  name: string;
  /** 下载地址：默认走公共 GitHub 加速前缀，国内直连更稳。 */
  url: string;
  /** GitHub 原始直链，加速服务不可用时可用于排查。 */
  originUrl: string;
  /** 所属 Release 的 tag。 */
  tag: string;
}

interface DownloadsPayload {
  desktop: DownloadAsset | null;
  android: DownloadAsset | null;
}

let cached: { at: number; payload: DownloadsPayload } | null = null;
let inflight: Promise<DownloadsPayload> | null = null;

async function fetchLatestAsset(repo: string, pattern: RegExp): Promise<DownloadAsset | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'SakuraMusic-Gateway',
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const release = (await response.json()) as {
      tag_name?: string;
      assets?: { name: string; browser_download_url: string }[];
    };
    const asset = release.assets?.find((entry) => pattern.test(entry.name));
    if (!asset) return null;
    return {
      name: asset.name,
      url: config.downloadAccelerator
        ? `${config.downloadAccelerator}${asset.browser_download_url}`
        : asset.browser_download_url,
      originUrl: asset.browser_download_url,
      tag: release.tag_name ?? '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadLatest(): Promise<DownloadsPayload> {
  const [desktop, android] = await Promise.all([
    fetchLatestAsset(DESKTOP_REPO, DESKTOP_ASSET),
    fetchLatestAsset(ANDROID_REPO, ANDROID_ASSET),
  ]);
  return { desktop, android };
}

export async function registerDownloadRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/downloads', async (_request, reply) => {
    const now = Date.now();
    if (!cached || now - cached.at >= CACHE_TTL_MS) {
      if (!inflight) inflight = loadLatest().finally(() => { inflight = null; });
      const latest = await inflight;
      // 单个仓库失败时保留上一次成功的结果，避免一次网络抖动把按钮打回 Releases 页。
      const merged: DownloadsPayload = {
        desktop: latest.desktop ?? cached?.payload.desktop ?? null,
        android: latest.android ?? cached?.payload.android ?? null,
      };
      const found = merged.desktop !== null || merged.android !== null;
      cached = { at: found ? now : now - CACHE_TTL_MS + FAILURE_RETRY_MS, payload: merged };
    }
    reply.header(
      'Cache-Control',
      cached.payload.desktop || cached.payload.android ? 'public, max-age=300' : 'no-store',
    );
    return reply.send(cached.payload);
  });
}
