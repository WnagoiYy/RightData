import { groupByParent, isPrimaryPage, navGroups, type SystemMenu } from '../../lib/navigation';
import type { RoleBody } from '../config/types';

export type PermissionMenu = {
  id: string;
  name: string;
  parentId?: string;
  permissions?: string[];
  disabled?: boolean;
  roleIds?: string[];
};
export type MenuCatalog = { items: PermissionMenu[]; groups?: PermissionMenu[] };
export type MenuRow = PermissionMenu & { children?: MenuRow[]; leaves: string[] };

function parentOf(item: PermissionMenu) {
  if (item.id.startsWith('page:') && isPrimaryPage(item.id.slice(5))) return '';
  // Older catalogues prefix the parent of every dynamic menu, including system groups.
  return (item.parentId || '').replace(/^menu:group:/, 'group:');
}

function branch(item: PermissionMenu, children: MenuRow[]): MenuRow {
  return children.length ? { ...item, children, leaves: children.flatMap(child => child.leaves) }
    : { ...item, leaves: [item.id] };
}

export function menuTree(catalog: MenuCatalog, systemMenus?: SystemMenu[]) {
  const groups: PermissionMenu[] = catalog.groups ? [...catalog.groups] : navGroups.flatMap(section => section.groups.map(group => {
    const id = `group:${group.key}`;
    return { id, name: systemMenus?.find(menu => menu.id === id)?.name || group.label };
  }));
  if (!groups.some(group => group.id === 'group:dynamic')) groups.push({ id: 'group:dynamic', name: '业务菜单' });
  const byParent = groupByParent(catalog.items, parentOf);
  const build = (parent: string): MenuRow[] => (byParent.get(parent) || []).map(item => branch(item, build(item.id)));
  const rows = build('');
  for (const group of groups) {
    const children = build(group.id);
    if (children.length) rows.push(branch(group, children));
  }
  return rows;
}

export function filterTree(rows: MenuRow[], query: string): MenuRow[] {
  if (!query) return rows;
  return rows.flatMap(row => {
    if (row.name.toLowerCase().includes(query)) return [row];
    const matches = filterTree(row.children || [], query);
    return matches.length ? [branch(row, matches)] : [];
  });
}

export function selectedLeaves(rows: MenuRow[], role: RoleBody) {
  const explicit = role.menuIds && new Set(role.menuIds);
  const permissions = new Set(role.permissions);
  const selected = new Set<string>();
  const visit = (row: MenuRow) => {
    const inherited = !explicit && !!row.permissions?.length && permissions.has(row.permissions[0]);
    if (permissions.has('*') || (!row.id.startsWith('group:') && (explicit?.has(row.id) || inherited))) {
      for (const id of row.leaves) selected.add(id);
    } else row.children?.forEach(visit);
  };
  rows.forEach(visit);
  return selected;
}

// A saved dynamic directory grants its entire subtree. Keep that grant intact
// unless a child was deselected, then grant only the remaining descendants.
export function menuGrants(rows: MenuRow[], selected: Set<string>, original: string[] = []) {
  const previous = new Set(original);
  const grants = new Set<string>();
  function visit(row: MenuRow, inherited = false) {
    const keep = previous.has(row.id) && !row.id.startsWith('group:') && row.leaves.every(id => selected.has(id));
    if (keep || (!inherited && !row.children && selected.has(row.id))) grants.add(row.id);
    row.children?.forEach(child => visit(child, inherited || keep));
  }
  rows.forEach(row => visit(row));
  return [...grants];
}
