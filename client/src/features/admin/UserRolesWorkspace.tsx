import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Button, Checkbox, Empty, Input, Space, Spin, Tag } from 'antd';
import { ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import type { Api, User } from '../../lib/api';
import { Failure } from '../../components/Feedback';
import { FilterField } from '../../components/FilterField';
import type { RoleBody, SharedConfig } from '../config/types';
import './access.css';

export function UserRolesWorkspace({ api, currentUser, onChanged }: { api: Api; currentUser: User; onChanged: () => void }) {
  const { message, modal } = App.useApp();
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<SharedConfig<RoleBody>[]>([]);
  const [selected, setSelected] = useState<User>();
  const [checked, setChecked] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const dirty = !!selected && JSON.stringify([...checked].sort()) !== JSON.stringify([...(selected.roleIds || [])].sort());
  const load = useCallback(() => {
    if (pending.current) return pending.current;
    setLoading(true); setError(undefined);
    const request = Promise.all([api.request<{ items: User[] }>('/api/v1/users'), api.request<{ items: SharedConfig<RoleBody>[] }>('/api/v1/configs?kind=role')])
      .then(([accounts, assignments]) => {
        setUsers(accounts.items); setRoles(assignments.items);
        setSelected(previous => { const next = accounts.items.find(user => user.id === previous?.id) || accounts.items.find(user => user.id !== currentUser.id) || accounts.items[0]; setChecked(next?.roleIds || []); return next; });
      }).catch(setError).finally(() => { setLoading(false); pending.current = undefined; });
    pending.current = request;
    return request;
  }, [api, currentUser.id]);
  useEffect(() => { void load(); }, [load]);
  const discardThen = (action: () => void) => { if (!dirty) action(); else modal.confirm({ title: '放弃未保存的角色分配？', okText: '放弃更改', cancelText: '继续编辑', onOk: action }); };
  const save = async () => {
    if (!selected) return;
    setSaving(true); setError(undefined);
    try {
      await api.request(`/api/v1/users/${encodeURIComponent(selected.id)}/roles`, { method: 'PUT', body: { roleIds: checked, expectedRoleIds: selected.roleIds || [] } });
      message.success('用户角色已保存'); await load(); onChanged();
    } catch (cause) { setError(cause); }
    finally { setSaving(false); }
  };
  const visible = users.filter(user => user.username.toLowerCase().includes(search.trim().toLowerCase()));
  const locked = selected?.id === currentUser.id;
  return <div className="workspace-stack access-workspace">
    <div className="toolbar"><FilterField label="账号"><Input.Search allowClear placeholder="查找用户" aria-label="查找用户" value={search} onChange={event => setSearch(event.target.value)} className="search-input" /></FilterField><div className="toolbar-spacer" /><Button icon={<ReloadOutlined />} loading={loading} disabled={saving} onClick={() => discardThen(() => void load())}>刷新</Button></div>
    <Failure error={error} retry={() => discardThen(() => void load())} />
    <div className="access-columns" aria-busy={loading}>
      <div className="access-users" aria-label="用户列表">
        {visible.map(user => <button type="button" key={user.id} className={`access-user${selected?.id === user.id ? ' is-selected' : ''}`} aria-pressed={selected?.id === user.id} disabled={loading || saving} onClick={() => discardThen(() => { setSelected(user); setChecked(user.roleIds || []); })}><span>{user.username}</span>{user.disabled && <Tag>停用</Tag>}<span className="access-count">{user.roleIds?.length || 0}</span></button>)}
        {!loading && !visible.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的用户" />}
      </div>
      <section className="access-panel" aria-label="角色分配">
        <div className="access-panel-toolbar"><Space wrap><strong>{selected?.username || '选择用户'}</strong>{selected?.disabled && <Tag>账号已停用</Tag>}<span className="access-muted">已选 {checked.length} 个角色</span>{dirty && <Tag color="gold">未保存</Tag>}</Space><Button type="primary" icon={<SaveOutlined />} disabled={!selected || locked || !dirty || loading} loading={saving} onClick={() => void save()}>保存分配</Button></div>
        {locked && <p className="access-notice">自己的角色需由其他管理员修改。</p>}
        <Spin spinning={loading}><div className="access-role-list">
          {roles.map(role => <Checkbox key={role.id} checked={checked.includes(role.id)} disabled={locked || !selected || loading || saving} onChange={event => setChecked(value => event.target.checked ? [...value, role.id] : value.filter(id => id !== role.id))}><span>{role.name}</span>{role.body.enabled === false && <Tag>停用</Tag>}{role.body.description && <span className="access-role-description">{role.body.description}</span>}</Checkbox>)}
          {!loading && !roles.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无角色，请先在角色管理中创建" />}
        </div></Spin>
      </section>
    </div>
  </div>;
}
