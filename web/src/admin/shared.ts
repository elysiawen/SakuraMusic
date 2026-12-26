/** 管理后台各页面共用的小工具：错误码文案、状态映射、格式化。 */
import { ApiError } from '@/api/client';

/** 管理后台表格的每页条数选项：默认 10，可切到 30 / 50。 */
export const ADMIN_PAGE_SIZES: readonly number[] = [10, 30, 50];

/** 管理后台表格默认每页条数。 */
export const ADMIN_DEFAULT_PAGE_SIZE: number = 10;

/** 网关的管理端错误码 → 中文提示；未收录的退回服务端 message。 */
const ADMIN_ERROR_TEXT: Record<string, string> = {
  admin_required: '需要管理员权限',
  cannot_modify_self: '不能对自己的账号执行该操作',
  last_admin: '至少要保留一名管理员',
  invalid_role: '角色取值不合法',
  invalid_nickname: '昵称格式不正确',
  weak_password: '密码至少需要 8 位',
  user_not_found: '用户不存在或已被删除',
  // 网关对共享 / 邀请码的 404 用的是带 vip_ 前缀的错误码。
  vip_share_not_found: '该共享不存在或已撤销',
  vip_share_invite_not_found: '该邀请码不存在或已失效',
  share_not_found: '该共享不存在或已撤销',
  invite_not_found: '该邀请码不存在或已失效',
  session_not_found: '该会话不存在或已过期',
  device_not_found: '该设备已不在线',
  not_found: '目标不存在或已被删除',
};

export function adminErrorMessage(error: unknown, fallback = '操作失败'): string {
  if (error instanceof ApiError) {
    return ADMIN_ERROR_TEXT[error.code] ?? error.message ?? fallback;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

const CREDENTIAL_STATUS_LABEL: Record<string, string> = {
  active: '有效',
  invalid: '已失效',
  expired: '已过期',
  unknown: '未知',
};

const CREDENTIAL_STATUS_COLOR: Record<string, string> = {
  active: 'var(--success)',
  invalid: 'var(--danger)',
  expired: 'var(--danger)',
  unknown: 'var(--text-mute)',
};

export function credentialStatusLabel(status: string): string {
  return CREDENTIAL_STATUS_LABEL[status] ?? status;
}

export function credentialStatusColor(status: string): string {
  return CREDENTIAL_STATUS_COLOR[status] ?? 'var(--text-mute)';
}

export function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('zh-CN');
}

export function displayName(user: { nickname?: string | null; username: string }): string {
  return user.nickname || user.username;
}

/** 把冗长的 UA 归纳成「客户端 · 系统」，完整值由调用方放在 title 里。 */
export function describeUserAgent(ua: string | null): string {
  if (!ua) return '未知设备';

  /*
   * 统一格式：`SakuraMusic/<版本> (<Client>; <Platform>; <Extra>)`。
   * 网页端因为浏览器限制改不了 UA，格式里没有版本，冗余信息放在第三个字段。
   */
  const tagged = ua.match(/^SakuraMusic(?:\/([^\s(]+))?\s*\(([^)]*)\)/i);
  if (tagged) {
    const parts = tagged[2]
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    const client = (parts[0] ?? '').toLowerCase();
    const platform = parts[1] ?? '';
    const extra = parts[2] ?? '';
    if (client === 'desktop') {
      return platform ? `桌面客户端 · ${platform}` : '桌面客户端';
    }
    if (client === 'android') {
      const version = /^\d/.test(platform) ? `Android ${platform}` : platform || 'Android';
      return `安卓客户端 · ${version}`;
    }
    if (client === 'web') {
      const details = [platform, extra].filter(Boolean).join(' · ');
      return details ? `网页端 · ${details}` : '网页端';
    }
  }

  // 旧格式：已发布的桌面端 / 安卓端仍可能留在历史会话里。
  if (/^SakuraDesktop\//i.test(ua)) return '桌面客户端';
  if (/^okhttp\//i.test(ua)) return '安卓客户端';

  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : '浏览器';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad|iPod/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} · ${os}` : browser;
}

export const DEVICE_KIND_LABEL: Record<string, string> = {
  web: '网页端',
  android: 'Android',
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

/** 设备形态展示文案；不认识的形态统一显示「未知设备」。 */
export function deviceKindText(kind: string): string {
  return DEVICE_KIND_LABEL[kind] ?? '未知设备';
}

export function deviceKey(device: { userId: string; deviceId: string }): string {
  return `${device.userId}:${device.deviceId}`;
}
