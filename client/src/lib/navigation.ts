import type { User } from './api';
import { hasPermission } from './api';

export type PageKey = 'knowledge' | 'tasks' | 'feedback' | 'menu-requests' | 'overview' | 'screens' | 'screen-resources' | 'users' | 'roles' | 'user-roles' | 'menu-permissions' | 'connections' | 'reports' | 'dashboards' | 'menus' | 'bulletins' | 'queries' | 'files' | 'mcp' | 'docs' | 'online-links' | 'data' | 'table-info' | 'dacp' | 'import' | 'databases' | 'collector' | 'access-log' | 'relay-log' | 'query-log' | 'import-log' | 'export-log' | 'collector-log';
export type NavEntry = { key: PageKey; label: string; permission?: string };
export const primaryPages: NavEntry[] = [
  { key: 'overview', label: '系统概览' },
  { key: 'screens', label: '数据大屏', permission: 'resources.read' },
];
export const isPrimaryPage = (key: string | undefined) => primaryPages.some(page => page.key === key);

export const navGroups: { key: string; label: string; groups: { key: string; label: string; entries: NavEntry[] }[] }[] = [
  { key: 'system', label: '权限与系统', groups: [
    { key: 'collaboration', label: '协作事务', entries: [{ key: 'knowledge', label: '系统文档' }, { key: 'tasks', label: '任务系统' }, { key: 'feedback', label: '问题反馈' }, { key: 'menu-requests', label: '菜单申请' }] },
    { key: 'admin', label: '权限管理', entries: [{ key: 'users', label: '用户管理', permission: 'users.manage' }, { key: 'roles', label: '角色管理', permission: 'users.manage' }, { key: 'user-roles', label: '用户角色', permission: 'users.manage' }, { key: 'menus', label: '菜单管理', permission: 'config.write' }, { key: 'menu-permissions', label: '菜单权限', permission: 'users.manage' }] },
    { key: 'config', label: '应用配置', entries: [
      { key: 'screen-resources', label: '大屏配置', permission: 'config.write' },
      { key: 'connections', label: '连接管理', permission: 'datasets.manage' },
      { key: 'queries', label: '查询定义', permission: 'config.write' },
      { key: 'reports', label: '报表配置', permission: 'config.write' },
      { key: 'dashboards', label: '看板管理', permission: 'config.write' },
      { key: 'bulletins', label: '通报配置', permission: 'config.write' },
    ] },
  ] },
  { key: 'development', label: '开发与运维', groups: [
    { key: 'resources', label: '资源中心', entries: [{ key: 'files', label: '文件管理', permission: 'files.read' }, { key: 'mcp', label: 'MCP管理' }, { key: 'docs', label: '接口管理', permission: 'docs.read' }, { key: 'online-links', label: '在线链接', permission: 'resources.read' }] },
    { key: 'data-management', label: '数据管理', entries: [{ key: 'data', label: '数据查询', permission: 'data.read' }, { key: 'table-info', label: '数据表信息', permission: 'data.read' }, { key: 'dacp', label: 'DACP查询' }, { key: 'import', label: '数据导入', permission: 'data.write' }, { key: 'databases', label: '数据库运维', permission: 'datasets.manage' }, { key: 'collector', label: '流程开发', permission: 'data.write' }] },
    { key: 'logs', label: '系统日志', entries: [
      { key: 'access-log', label: '访问日志', permission: 'logs.read' }, { key: 'relay-log', label: '中转日志', permission: 'logs.read' }, { key: 'collector-log', label: '流程日志', permission: 'logs.read' },
      { key: 'query-log', label: '查询日志', permission: 'logs.read' }, { key: 'import-log', label: '导入日志', permission: 'logs.read' }, { key: 'export-log', label: '导出日志', permission: 'logs.read' },
    ] },
  ] },
];
export const pages = [...primaryPages, ...navGroups.flatMap(group => group.groups.flatMap(section => section.entries))];
export type SystemMenu = { id: string; name: string; parentId?: string; order?: number; system: boolean; page?: string; hidden?: boolean };
export type MenuResponse = { items: DynamicMenu[]; systemItems?: SystemMenu[] };
export function systemPageLabel(page: string | undefined, fallback: string) {
  return page === 'collector' ? '流程开发' : page === 'collector-log' ? '流程日志' : fallback;
}
export function systemSettingsLabel(user: User, systemItems?: SystemMenu[]) {
  if (systemItems !== undefined) {
    const item = systemItems.find(entry => entry.id === 'page:system-settings' && entry.page === 'system-settings');
    if (!item) return undefined;
    return item.name === '系统配置' ? '系统设置' : item.name;
  }
  const granted = hasPermission(user.permissions, 'config.write') &&
    (!user.menuIds || hasPermission(user.permissions, '*') || user.menuIds.includes('page:system-settings'));
  return granted ? '系统设置' : undefined;
}
export function allowedPages(user: User, systemItems?: SystemMenu[]) {
  if (systemItems !== undefined) return systemItems.flatMap(item => {
    const page = pages.find(page => page.key === item.page);
    return page ? [{ ...page, label: systemPageLabel(item.page, item.name) }] : [];
  });
  return pages.filter(page => (!page.permission || hasPermission(user.permissions, page.permission)) && (!user.menuIds || hasPermission(user.permissions, '*') || user.menuIds.includes(`page:${page.key}`)));
}
export type DynamicMenu = { id: string; name: string; resourceId?: string; resourceKind?: string; children?: DynamicMenu[]; parentId?: string; order?: number; hidden?: boolean };
export function groupByParent<T>(menus: T[], parentOf: (menu: T) => string) {
  const groups = new Map<string, T[]>();
  for (const menu of menus) {
    const parent = parentOf(menu);
    const siblings = groups.get(parent);
    if (siblings) siblings.push(menu);
    else groups.set(parent, [menu]);
  }
  return groups;
}
export function groupDynamicMenus(menus: DynamicMenu[]) {
  const groups = groupByParent(menus.filter(menu => !menu.hidden), menu => menu.parentId || '');
  for (const siblings of groups.values()) {
    siblings.sort((a, b) => (a.order || 0) - (b.order || 0) || a.id.localeCompare(b.id));
  }
  return groups;
}
export function flattenMenus(menus: DynamicMenu[]): DynamicMenu[] { return menus.flatMap(menu => [menu, ...flattenMenus(menu.children || [])]); }
