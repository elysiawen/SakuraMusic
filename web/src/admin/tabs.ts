/** 管理后台的三个页签。侧边栏与内容区共用同一份定义，避免两边文案/顺序漂移。 */
export type AdminTab = 'overview' | 'users' | 'sessions' | 'devices' | 'shares';

export const ADMIN_TABS: Array<{ key: AdminTab; label: string; icon: string }> = [
  { key: 'overview', label: '概览', icon: 'sparkles' },
  { key: 'users', label: '用户管理', icon: 'users' },
  { key: 'devices', label: '在线设备', icon: 'device' },
  { key: 'sessions', label: '登录会话', icon: 'clock' },
  { key: 'shares', label: '共享与凭据', icon: 'link' },
];

/** 管理后台的路径前缀；页签切换时用 History API 同步到这个地址下。 */
export const ADMIN_BASE_PATH = '/admin';

/** 页签对应的地址：概览是 /admin，其余是 /admin/<tab>。 */
export function adminPath(tab: AdminTab): string {
  return tab === 'overview' ? ADMIN_BASE_PATH : `${ADMIN_BASE_PATH}/${tab}`;
}

/** 从地址反推页签；刷新、前进后退、直接粘贴地址都走这里。 */
export function adminTabFromPath(pathname: string): AdminTab {
  const clean = pathname.replace(/\/+$/, '');
  if (clean.endsWith('/users')) return 'users';
  if (clean.endsWith('/sessions')) return 'sessions';
  if (clean.endsWith('/devices')) return 'devices';
  if (clean.endsWith('/shares')) return 'shares';
  return 'overview';
}
