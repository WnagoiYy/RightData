import type { User } from './api';
import { hasPermission } from './api';

export type PageKey = 'todos' | 'knowledge' | 'tasks' | 'feedback' | 'menu-requests' | 'overview' | 'screens' | 'screen-resources' | 'users' | 'roles' | 'user-roles' | 'menu-permissions' | 'connections' | 'reports' | 'dashboards' | 'menus' | 'bulletins' | 'queries' | 'files' | 'mcp' | 'docs' | 'online-links' | 'data' | 'table-info' | 'dacp' | 'import' | 'databases' | 'development' | 'collection-log' | 'collector' | 'access-log' | 'relay-log' | 'query-log' | 'import-log' | 'export-log' | 'collector-log';
export type NavEntry = { key: PageKey; label: string };
export const primaryPages: NavEntry[] = [
  { key: 'overview', label: '系统概览' },
  { key: 'screens', label: '数据大屏' },
];
export const isPrimaryPage = (key: string | undefined) => primaryPages.some(page => page.key === key);

export const navGroups: { key: string; label: string; groups: { key: string; label: string; entries: NavEntry[] }[] }[] = [
  { key: 'system', label: '权限与系统', groups: [
    { key: 'collaboration', label: '协作事务', entries: [{ key: 'todos', label: '个人待办' }, { key: 'knowledge', label: '系统文档' }, { key: 'tasks', label: '任务系统' }, { key: 'feedback', label: '问题反馈' }, { key: 'menu-requests', label: '菜单申请' }] },
    { key: 'admin', label: '权限管理', entries: [{ key: 'users', label: '用户管理' }, { key: 'roles', label: '角色管理' }, { key: 'user-roles', label: '用户角色' }, { key: 'menus', label: '菜单管理' }, { key: 'menu-permissions', label: '菜单权限' }] },
    { key: 'config', label: '应用配置', entries: [
      { key: 'screen-resources', label: '大屏配置' },
      { key: 'connections', label: '连接管理' },
      { key: 'queries', label: '查询定义' },
      { key: 'reports', label: '报表配置' },
      { key: 'dashboards', label: '看板管理' },
      { key: 'bulletins', label: '通报配置' },
    ] },
  ] },
  { key: 'development', label: '开发与运维', groups: [
    { key: 'resources', label: '资源中心', entries: [{ key: 'files', label: '文件管理' }, { key: 'mcp', label: 'MCP管理' }, { key: 'docs', label: '接口管理' }, { key: 'online-links', label: '在线链接' }] },
    { key: 'data-management', label: '数据管理', entries: [
      { key: 'development', label: '数据开发' },
      { key: 'import', label: '数据导入' },
      { key: 'data', label: '数据查询' },
      { key: 'collector', label: '流程开发' },
      { key: 'dacp', label: 'DACP查询' },
      { key: 'databases', label: '数据库运维' },
      { key: 'table-info', label: '数据表信息' },
    ] },
    { key: 'logs', label: '系统日志', entries: [
      { key: 'access-log', label: '访问日志' }, { key: 'relay-log', label: '中转日志' }, { key: 'collection-log', label: '采集日志' }, { key: 'collector-log', label: '流程日志' },
      { key: 'query-log', label: '查询日志' }, { key: 'import-log', label: '导入日志' }, { key: 'export-log', label: '导出日志' },
    ] },
  ] },
];
export const pages = [...primaryPages, ...navGroups.flatMap(group => group.groups.flatMap(section => section.entries))];
export type SystemMenu = { id: string; name: string; parentId?: string; order?: number; system: boolean; page?: string; hidden?: boolean };
export type MenuResponse = { items: DynamicMenu[]; systemItems?: SystemMenu[] };
export function systemPageLabel(page: string | undefined, fallback: string) {
  return page === 'collector' ? '流程开发' : page === 'collector-log' ? '流程日志' : fallback;
}
export function allowedPages(user: User, systemItems?: SystemMenu[]) {
  if (systemItems !== undefined) return systemItems.flatMap(item => {
    const page = pages.find(page => page.key === item.page);
    return page ? [{ ...page, label: systemPageLabel(item.page, item.name) }] : [];
  });
  if (hasPermission(user.permissions, '*')) return pages;
  return pages.filter(page => user.menuIds?.includes(`page:${page.key}`));
}
export function resourceLabel(item: { resourceCode?: string; name: string }) {
  return item.resourceCode ? `[${item.resourceCode}] ${item.name}` : item.name;
}
export type DynamicMenu = { resourceCode?: string; id: string; name: string; resourceId?: string; resourceKind?: string; children?: DynamicMenu[]; parentId?: string; order?: number; hidden?: boolean };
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

type MenuTableRow<T> = T & { children?: MenuTableRow<T>[] };

export function menuTableTree<T extends { id: string }>(menus: T[], policy: (item: T) => {
  parentId?: unknown; order?: unknown; hidden?: unknown; system?: unknown; page?: unknown;
}, key: (item: T) => string = item => item.id) {
  const byParent = groupByParent(menus, item => {
    const body = policy(item);
    return body.system && isPrimaryPage(String(body.page)) ? '' : String(body.parentId || '');
  });
  const branches = menus.filter(item => byParent.has(key(item)) && !policy(item).hidden);
  const expanded = branches.filter(item => !policy(item).system).map(item => item.id);
  const rows = (parentId: string): MenuTableRow<T>[] => {
    const siblings = byParent.get(parentId);
    if (!siblings) return [];
    byParent.delete(parentId);
    return siblings.sort((a, b) => Number(policy(a).order || 0) - Number(policy(b).order || 0) || key(a).localeCompare(key(b)))
      .flatMap(item => {
        const children = rows(key(item));
        return policy(item).hidden === true ? children : [{ ...item, ...(children.length ? { children } : {}) }];
      });
  };
  return { rows: rows(''), expanded, all: branches.map(item => item.id) };
}
