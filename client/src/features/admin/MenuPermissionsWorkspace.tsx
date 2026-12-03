import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Input, Select, Space, Spin, Tag, Tree } from 'antd';
import type { DataNode } from 'antd/es/tree';
import { ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import type { Api } from '../../lib/api';
import { Failure } from '../../components/Feedback';
import { FilterField } from '../../components/FilterField';
import type { RoleBody, SharedConfig } from '../config/types';
import './access.css';
import { isPrimaryPage, type SystemMenu } from '../../lib/navigation';

type PermissionMenu = { id: string; name: string; parentId: string; permissions: string[]; disabled?: boolean; roleIds?: string[] };
const groups = [{ id: 'admin', name: '系统管理' }, { id: 'config', name: '配置管理' }, { id: 'resources', name: '资源管理' }, { id: 'data-management', name: '数据管理' }, { id: 'logs', name: '系统日志' }, { id: 'dynamic', name: '业务菜单' }];
function selectedMenus(role: SharedConfig<RoleBody>, catalog: PermissionMenu[]) {
  if (role.body.menuIds) return role.body.menuIds;
  return catalog.filter(menu => role.body.permissions?.includes('*') || role.body.permissions?.includes(menu.permissions[0])).map(menu => menu.id);
}

export function MenuPermissionsWorkspace({ api, onChanged, systemMenus }: { api: Api; onChanged: () => void; systemMenus?: SystemMenu[] }) {
  const { message, modal } = App.useApp();
  const [roles, setRoles] = useState<SharedConfig<RoleBody>[]>([]);
  const [catalog, setCatalog] = useState<PermissionMenu[]>([]);
  const [catalogGroups, setCatalogGroups] = useState<PermissionMenu[]>();
  const [selectedId, setSelectedId] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const selectedRef = useRef(selectedId); selectedRef.current = selectedId;
  const selected = roles.find(role => role.id === selectedId);
  const unrestricted = selected?.body.permissions?.includes('*');
  const original = selected ? selectedMenus(selected, catalog) : [];
  const dirty = !!selected && JSON.stringify([...checked].sort()) !== JSON.stringify([...original].sort());
  const load = useCallback(() => {
    if (pending.current) return pending.current;
    setLoading(true); setError(undefined);
    const request = Promise.all([api.request<{ items: SharedConfig<RoleBody>[] }>('/api/v1/configs?kind=role'), api.request<{ items: PermissionMenu[]; groups?: PermissionMenu[] }>('/api/v1/permission-menus')])
      .then(([roleList, menus]) => {
        setRoles(roleList.items); setCatalog(menus.items); setCatalogGroups(menus.groups);
        const next = roleList.items.find(role => role.id === selectedRef.current) || roleList.items[0];
        setSelectedId(next?.id || ''); setChecked(next ? selectedMenus(next, menus.items) : []);
      }).catch(setError).finally(() => { setLoading(false); pending.current = undefined; });
    pending.current = request; return request;
  }, [api]);
  useEffect(() => { void load(); }, [load]);
  const discardThen = (action: () => void) => { if (!dirty) action(); else modal.confirm({ title: '放弃未保存的菜单权限？', okText: '放弃更改', cancelText: '继续编辑', onOk: action }); };
  const tree = useMemo(() => {
    const build = (parent: string, seen = new Set<string>()): DataNode[] => catalog.filter(menu => (menu.id.startsWith('page:') && isPrimaryPage(menu.id.slice(5)) ? '' : menu.parentId) === parent && !seen.has(menu.id)).map(menu => {
      const children = build(menu.id, new Set([...seen, menu.id]));
      const restricted = !!menu.roleIds?.length && !menu.roleIds.includes(selectedId);
      return { key: menu.id, title: <Space size={6}><span>{menu.name}</span>{menu.disabled && <Tag>停用</Tag>}{restricted && <Tag color="orange">另有限定角色</Tag>}</Space>, children, dataName: menu.name };
    });
    const sections: { id: string; name: string }[] = catalogGroups !== undefined ? [...catalogGroups] : groups.map(group => ({ id: `group:${group.id}`, name: systemMenus?.find(menu => menu.id === `group:${group.id}`)?.name || group.name }));
    if (!sections.some(group => group.id === 'group:dynamic')) sections.push({ id: 'group:dynamic', name: '业务菜单' });
    return [...build(''), ...sections.map(group => ({ key: group.id, title: group.name, children: build(group.id) })).filter(group => group.children.length)];
  }, [catalog, catalogGroups, selectedId, systemMenus]);
  const save = async () => {
    if (!selected) return;
    setSaving(true); setError(undefined);
    try {
      const result = await api.request<SharedConfig<RoleBody>>(`/api/v1/roles/${encodeURIComponent(selected.id)}/menus`, { method: 'PUT', body: { menuIds: checked.filter(id => catalog.some(menu => menu.id === id)), version: selected.version } });
      setRoles(value => value.map(role => role.id === result.id ? result : role)); setChecked(result.body.menuIds || []);
      message.success('菜单权限已保存'); onChanged();
    } catch (cause) { setError(cause); }
    finally { setSaving(false); }
  };
  return <div className="workspace-stack access-workspace access-menu-workspace">
    <div className="toolbar"><FilterField label="角色"><Select aria-label="选择角色" className="access-role-select" showSearch optionFilterProp="label" placeholder="选择角色" value={selectedId || undefined} disabled={loading || saving} options={roles.map(role => ({ value: role.id, label: `${role.name}${role.body.enabled === false ? '（停用）' : ''}` }))} onChange={id => discardThen(() => { const role = roles.find(item => item.id === id); setSelectedId(id); setChecked(role ? selectedMenus(role, catalog) : []); })} /></FilterField><div className="toolbar-spacer" /><Button icon={<ReloadOutlined />} loading={loading} disabled={saving} onClick={() => discardThen(() => void load())}>刷新</Button><Button type="primary" icon={<SaveOutlined />} disabled={!selected || unrestricted || loading || (!dirty && selected.body.menuIds !== undefined)} loading={saving} onClick={() => void save()}>保存权限</Button></div>
    <Failure error={error} retry={() => discardThen(() => void load())} />
    {unrestricted && <Alert type="info" showIcon title="此角色拥有全部权限；如需限制菜单，请先在角色管理中移除“实例管理员”权限。" />}
    {selected?.body.enabled === false && <Alert type="warning" showIcon title="此角色已停用，授权将在启用后生效。" />}
    <section className="access-panel" aria-label="菜单授权树">
      <div className="access-panel-toolbar"><Input.Search aria-label="查找菜单" placeholder="查找菜单" allowClear value={search} onChange={event => setSearch(event.target.value)} className="search-input" /><Space wrap><span className="access-muted">已选 {checked.length} 个菜单</span>{dirty && <Tag color="gold">未保存</Tag>}<Button size="small" disabled={!selected || unrestricted || loading || saving} onClick={() => setChecked(catalog.map(menu => menu.id))}>全选</Button><Button size="small" disabled={!selected || unrestricted || loading || saving} onClick={() => setChecked([])}>清空</Button></Space></div>
      <Spin spinning={loading}><div className="access-tree">
        {selected ? <Tree key={catalog.map(menu => menu.id).join('|')} checkable defaultExpandAll blockNode selectable={false} disabled={unrestricted || saving || loading} treeData={tree} checkedKeys={unrestricted ? catalog.map(menu => menu.id) : checked} onCheck={keys => setChecked((Array.isArray(keys) ? keys : keys.checked).map(String).filter(id => !id.startsWith('group:')))} filterTreeNode={node => !!search.trim() && String((node as DataNode & { dataName?: string }).dataName || '').toLowerCase().includes(search.trim().toLowerCase())} /> : !loading && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无角色，请先在角色管理中创建" />}
      </div></Spin>
    </section>
  </div>;
}
