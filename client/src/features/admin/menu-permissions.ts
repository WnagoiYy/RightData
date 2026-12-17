import { groupByParent, isPrimaryPage, navGroups, type SystemMenu } from '../../lib/navigation';
import type { RoleBody } from '../config/types';

export type PermissionMenu = {
  id: string;
  name: string;
  parentId?: string;
  disabled?: boolean;
  order?: number;
};
export type MenuCatalog = { items: PermissionMenu[]; groups?: PermissionMenu[] };
export type MenuRow = PermissionMenu & { children?: MenuRow[]; leaves: string[] };

function parentOf(item: PermissionMenu) {
  if (item.id.startsWith('page:') && isPrimaryPage(item.id.slice(5))) return '';
  if (item.parentId === 'group:dynamic') return '';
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
  const order = new Map(systemMenus?.map(menu => [menu.id, menu.order]));
  const compare = (a: PermissionMenu, b: PermissionMenu) =>
    (a.order ?? order.get(a.id) ?? 0) - (b.order ?? order.get(b.id) ?? 0) ||
    a.id.replace(/^menu:/, '').localeCompare(b.id.replace(/^menu:/, ''));
  const byParent = groupByParent(catalog.items, parentOf);
  for (const siblings of byParent.values()) siblings.sort(compare);
  const build = (parent: string): MenuRow[] => (byParent.get(parent) || []).map(item => branch(item, build(item.id)));
  const rows = build('');
  for (const group of groups) {
    const children = build(group.id);
    if (children.length) rows.push(branch(group, children));
  }
  return rows.sort(compare);
}

export function filterTree(rows: MenuRow[], query: string): MenuRow[] {
  if (!query) return rows;
  return rows.flatMap(row => {
    if (row.name.toLowerCase().includes(query)) return [row];
    const matches = filterTree(row.children || [], query);
    return matches.length ? [branch(row, matches)] : [];
  });
}

export function selectedLeaves(rows: MenuRow[], role: RoleBody, administrator = false) {
  const explicit = role.menuIds && new Set(role.menuIds);
  const selected = new Set<string>();
  const visit = (row: MenuRow) => {
    if (administrator || (!row.id.startsWith('group:') && explicit?.has(row.id))) {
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
