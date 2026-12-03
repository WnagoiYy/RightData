import type { User } from './api';
import { hasPermission } from './api';

export type PageKey = 'overview' | 'screens' | 'screen-resources' | 'users' | 'roles' | 'user-roles' | 'menu-permissions' | 'connections' | 'reports' | 'dashboards' | 'menus' | 'bulletins' | 'queries' | 'files' | 'docs' | 'online-links' | 'data' | 'dacp' | 'import' | 'databases' | 'collector' | 'system-settings' | 'access-log' | 'relay-log' | 'query-log' | 'import-log' | 'export-log' | 'collector-log';
export type NavEntry = { key: PageKey; label: string; permission?: string };
export const primaryPages: NavEntry[] = [
  { key: 'overview', label: '系统概览' },
  { key: 'screens', label: '数据大屏', permission: 'resources.read' },
];
export const isPrimaryPage = (key: string | undefined) => primaryPages.some(page => page.key === key);

export const navGroups: { key: string; label: string; groups: { key: string; label: string; entries: NavEntry[] }[] }[] = [
  { key: 'system', label: '权限与系统', groups: [
    { key: 'admin', label: '系统管理', entries: [{ key: 'users', label: '用户管理', permission: 'users.manage' }, { key: 'roles', label: '角色管理', permission: 'users.manage' }, { key: 'user-roles', label: '用户角色', permission: 'users.manage' }, { key: 'menus', label: '菜单管理', permission: 'config.write' }, { key: 'menu-permissions', label: '菜单权限', permission: 'users.manage' }] },
    { key: 'config', label: '配置管理', entries: [
      { key: 'screen-resources', label: '大屏配置', permission: 'config.write' },
      { key: 'connections', label: '连接管理', permission: 'datasets.manage' },
      { key: 'queries', label: '查询定义', permission: 'config.write' },
      { key: 'reports', label: '报表配置', permission: 'config.write' },
      { key: 'dashboards', label: '看板管理', permission: 'config.write' },
      { key: 'bulletins', label: '通报配置', permission: 'config.write' },
      { key: 'system-settings', label: '系统配置', permission: 'config.write' },
    ] },
  ] },
  { key: 'development', label: '开发与运维', groups: [
    { key: 'resources', label: '资源管理', entries: [{ key: 'files', label: '文件管理', permission: 'files.read' }, { key: 'docs', label: '接口管理', permission: 'docs.read' }, { key: 'online-links', label: '在线链接', permission: 'resources.read' }] },
    { key: 'data-management', label: '数据管理', entries: [{ key: 'data', label: '数据查询', permission: 'data.read' }, { key: 'dacp', label: 'DACP查询' }, { key: 'import', label: '数据导入', permission: 'data.write' }, { key: 'databases', label: '数据库运维', permission: 'datasets.manage' }, { key: 'collector', label: '流程开发', permission: 'data.write' }] },
    { key: 'logs', label: '系统日志', entries: [
      { key: 'access-log', label: '访问日志', permission: 'logs.read' }, { key: 'relay-log', label: '中转日志', permission: 'logs.read' }, { key: 'collector-log', label: '流程日志', permission: 'logs.read' },
      { key: 'query-log', label: '查询日志', permission: 'logs.read' }, { key: 'import-log', label: '导入日志', permission: 'logs.read' }, { key: 'export-log', label: '导出日志', permission: 'logs.read' },
    ] },
  ] },
];
export const pages = [...primaryPages, ...navGroups.flatMap(group => group.groups.flatMap(section => section.entries))];
export type SystemMenu = { id: string; name: string; parentId?: string; order?: number; system: boolean; page?: string };
export type MenuResponse = { items: DynamicMenu[]; systemItems?: SystemMenu[] };
export function systemPageLabel(page: string | undefined, fallback: string) {
  return page === 'collector' ? '流程开发' : page === 'collector-log' ? '流程日志' : fallback;
}
export function allowedPages(user: User, systemItems?: SystemMenu[]) {
  if (systemItems !== undefined) return systemItems.flatMap(item => {
    const page = pages.find(page => page.key === item.page);
    return page ? [{ ...page, label: systemPageLabel(item.page, item.name) }] : [];
  });
  return pages.filter(page => (!page.permission || hasPermission(user.permissions, page.permission)) && (!user.menuIds || hasPermission(user.permissions, '*') || user.menuIds.includes(`page:${page.key}`)));
}
export type DynamicMenu = { id: string; name: string; resourceId?: string; resourceKind?: string; children?: DynamicMenu[]; parentId?: string; order?: number; hidden?: boolean };
export function flattenMenus(menus: DynamicMenu[]): DynamicMenu[] { return menus.flatMap(menu => [menu, ...flattenMenus(menu.children || [])]); }
