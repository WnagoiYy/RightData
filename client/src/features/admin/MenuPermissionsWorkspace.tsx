import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Checkbox, Grid, Input, Tag, Tooltip, type TableProps } from 'antd';
import { CaretDownOutlined, CaretRightOutlined, InfoCircleOutlined, LockOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { isAccessDenied, errorMessage, type Api } from '../../lib/api';
import type { SystemMenu } from '../../lib/navigation';
import { Failure, ListLoadFailure } from '../../components/Feedback';
import { usePageVisible } from '../../lib/page-visibility';
import { FilterField } from '../../components/FilterField';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import type { RoleBody, SharedConfig } from '../config/types';
import { filterTree, menuGrants, menuTree, selectedLeaves, type MenuCatalog, type MenuRow } from './menu-permissions';
import './access.css';

type Role = SharedConfig<RoleBody>;
type Drafts = Map<string, Set<string>>;

function expandedIds(rows: MenuRow[]): string[] {
  return rows.flatMap(row => row.children ? [row.id, ...expandedIds(row.children)] : []);
}

export function MenuPermissionsWorkspace({ api, systemMenus }: { api: Api; systemMenus?: SystemMenu[] }) {
  const { notification, modal } = App.useApp();
  const narrow = Grid.useBreakpoint().xs;
  const menuWidth = narrow ? 142 : 220;
  const roleWidth = narrow ? 112 : 144;
  const [roles, setRoles] = useState<Role[]>([]);
  const [catalog, setCatalog] = useState<MenuCatalog>({ items: [] });
  const [drafts, setDrafts] = useState<Drafts>(new Map());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const visiblePage = usePageVisible();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const load = useCallback(() => {
    if (pending.current) return pending.current;
    setLoading(true);
    setError(undefined);
    const request = Promise.all([
      api.request<{ items: Role[] }>('/api/v1/configs?kind=role'),
      api.request<MenuCatalog>('/api/v1/permission-menus'),
    ]).then(([roleList, menus]) => {
      setRoles(roleList.items);
      setCatalog(menus);
      setDrafts(new Map());
    }).catch(cause => {
      if (isAccessDenied(cause)) {
        setRoles([]);
        setCatalog({ items: [] });
        setDrafts(new Map());
      }
      setError(cause);
    }).finally(() => { setLoading(false); pending.current = undefined; });
    pending.current = request;
    return request;
  }, [api]);
  useEffect(() => { void load(); }, [load]);

  const refresh = () => {
    if (!drafts.size) { void load(); return; }
    modal.confirm({ title: '放弃未保存的菜单权限？', okText: '放弃更改', cancelText: '继续编辑', onOk: load });
  };
  const rows = useMemo(() => menuTree(catalog, systemMenus), [catalog, systemMenus]);
  const original = useMemo(() => new Map(roles.map(role => [role.id, selectedLeaves(rows, role.body)])), [roles, rows]);
  const visible = useMemo(() => filterTree(rows, search.trim().toLowerCase()), [rows, search]);
  const visibleIds = useMemo(() => visible.flatMap(row => row.leaves), [visible]);
  const expanded = useMemo(() => expandedIds(visible).filter(id => !collapsed.has(id)), [visible, collapsed]);
  const busy = loading || saving;
  const change = (role: Role, ids: string[], checked: boolean) => {
    const initial = original.get(role.id)!;
    setDrafts(previous => {
      const next = new Map(previous);
      const selected = new Set(next.get(role.id) ?? initial);
      for (const id of ids) {
        if (checked) selected.add(id);
        else selected.delete(id);
      }
      if (selected.size === initial.size && [...initial].every(id => selected.has(id))) next.delete(role.id);
      else next.set(role.id, selected);
      return next;
    });
  };

  const save = async () => {
    if (busy || !drafts.size) return;
    const saved = new Map<string, Role>();
    const failures: string[] = [];
    setSaving(true);
    try {
      for (const role of roles) {
        const selected = drafts.get(role.id);
        if (!selected || role.body.permissions?.includes('*')) continue;
        try {
          const menuIds = menuGrants(rows, selected, role.body.menuIds);
          const result = await api.request<Role>(`/api/v1/roles/${encodeURIComponent(role.id)}/menus`, {
            method: 'PUT', body: { menuIds, version: role.version },
          });
          saved.set(role.id, result);
        } catch (cause) {
          failures.push(`${role.name}：${errorMessage(cause)}`);
        }
      }
      setRoles(current => current.map(role => saved.get(role.id) ?? role));
      setDrafts(current => new Map([...current].filter(([id]) => !saved.has(id))));
      if (failures.length) {
        notification.error({
          placement: 'bottomRight', title: saved.size ? `已保存 ${saved.size} 个角色，${failures.length} 个未保存` : '菜单权限保存失败',
          description: <div style={{ maxHeight: '30dvh', overflow: 'auto' }}>
            {failures.map((failure, index) => <div key={index}>{failure}</div>)}
          </div>,
        });
      } else {
        notification.success({ title: '菜单权限已保存', placement: 'bottomRight' });
      }
    } finally { setSaving(false); }
  };

  const columns: NonNullable<TableProps<MenuRow>['columns']> = [
    {
      key: 'menu', title: '菜单名称', fixed: 'left', width: menuWidth,
      render: (_, row) => <>
        <span className={row.children ? 'menu-branch' : undefined}>{row.name}</span>
        {row.disabled && <Tag>停用</Tag>}
      </>,
    },
    ...roles.map(role => {
      const unrestricted = role.body.permissions?.includes('*');
      const selected = drafts.get(role.id) ?? original.get(role.id)!;
      const checkbox = (name: string, ids: string[]) => {
        const count = ids.reduce((total, id) => total + Number(selected.has(id)), 0);
        const checked = !!count && count === ids.length;
        const partial = count > 0 && !checked;
        return <Checkbox aria-label={`${name}：${role.name}`} aria-checked={partial ? 'mixed' : checked}
          checked={checked} indeterminate={partial} disabled={busy || unrestricted || !ids.length}
          onChange={event => change(role, ids, event.target.checked)} />;
      };
      return {
        key: role.id, width: roleWidth, align: 'center' as const,
        title: <span className="role-column-heading">
          <span>{role.name}</span>
          {role.body.enabled === false && <Tag>停用</Tag>}
          {unrestricted && <Tooltip title="系统管理员拥有全部菜单权限"><LockOutlined aria-label="系统管理员拥有全部菜单权限" /></Tooltip>}
          {checkbox('全选', visibleIds)}
        </span>,
        render: (_: unknown, row: MenuRow) => {
          const restricted = !unrestricted && !!row.roleIds?.length && !row.roleIds.includes(role.id);
          return <div className="menu-grant">
            {checkbox(row.name, row.leaves)}
            {restricted && <Tooltip title="此菜单另有限定角色，仅勾选该角色无法访问">
              <InfoCircleOutlined tabIndex={0} aria-label="此菜单另有限定角色" />
            </Tooltip>}
          </div>;
        },
      };
    }),
  ];

  return <div className="workspace-stack menu-permission-matrix">
    <div className="toolbar">
      <FilterField label="菜单"><Input.Search allowClear placeholder="查找菜单" aria-label="查找菜单" className="search-input"
        value={search} onChange={event => { setSearch(event.target.value); setCollapsed(new Set()); }} /></FilterField>
      <div className="toolbar-spacer" />
      <Button aria-label="刷新" icon={<ReloadOutlined />} loading={loading} disabled={saving} onClick={refresh}>刷新</Button>
      <Button type="primary" aria-label="保存权限" icon={<SaveOutlined />} loading={saving} disabled={loading || !drafts.size} onClick={() => void save()}>保存权限</Button>
    </div>
    {visiblePage && <Failure error={error} retry={refresh} />}
    <WorkspaceTable<MenuRow> rowKey="id" size="small" bordered loading={loading} columns={columns}
      dataSource={roles.length ? visible : []} pagination={false} scroll={{ x: menuWidth + roles.length * roleWidth }}
      locale={{ emptyText: error && !roles.length ? <ListLoadFailure title="菜单权限加载失败" retry={refresh} /> : roles.length ? '没有匹配的菜单' : '暂无角色，请先在角色管理中创建' }}
      expandable={{
        expandedRowKeys: expanded, indentSize: narrow ? 12 : 18,
        onExpand: (open, row) => setCollapsed(previous => {
          const next = new Set(previous);
          if (open) next.delete(row.id);
          else next.add(row.id);
          return next;
        }),
        expandIcon: ({ expanded: open, record, onExpand }) => record.children
          ? <button type="button" className="menu-expander" aria-label={`${open ? '收起' : '展开'}${record.name}`} aria-expanded={open}
              onClick={event => onExpand(record, event)}>{open ? <CaretDownOutlined /> : <CaretRightOutlined />}</button>
          : <span className="menu-expander" />,
      }} />
  </div>;
}
