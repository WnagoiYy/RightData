import { WorkspaceTable } from '../../components/WorkspaceTable';
import { FilterField } from '../../components/FilterField';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Space, Tag } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { Api, User } from '../../lib/api';
import { Failure } from '../../components/Feedback';

import { UserEditor } from './UserEditor';

export function UsersWorkspace({ api, currentUser, onChanged }: { api: Api; currentUser: User; onChanged(): void | Promise<void> }) {
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<{ id: string; name: string; body: { enabled?: boolean; permissions?: string[] } }[]>([]);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [editing, setEditing] = useState<User | 'new'>();
  const pendingLoad = useRef<Promise<void> | undefined>(undefined);
  const load = useCallback(() => {
    if (pendingLoad.current) return pendingLoad.current;
    setBusy(true); setError(undefined);
    const pending = (async () => {
      try {
        const [list, roleList] = await Promise.all([api.request<{ items: User[] }>('/api/v1/users'), api.request<{ items: typeof roles }>('/api/v1/configs?kind=role')]);
        setUsers(list.items); setRoles(roleList.items);
      } catch (cause) { setUsers([]); setError(cause); }
      finally { setBusy(false); }
    })();
    pendingLoad.current = pending;
    void pending.finally(() => { if (pendingLoad.current === pending) pendingLoad.current = undefined; });
    return pending;
  }, [api]);
  useEffect(() => { void load(); }, [load]);
  return <div className="workspace-stack">
    <div className="toolbar"><FilterField label="用户"><Input.Search allowClear placeholder="查找用户" aria-label="查找用户" value={search} onChange={event => setSearch(event.target.value)} className="search-input" /></FilterField><div className="toolbar-spacer" /><Button icon={<ReloadOutlined />} onClick={() => void load()} loading={busy}>刷新</Button><Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>新建用户</Button></div>
    <Failure error={error} retry={() => void load()} />
    <WorkspaceTable rowKey="id" loading={busy} dataSource={users.filter(user => [user.username, user.displayName, user.phone, user.email, user.company, user.department, user.section, user.position].some(value => value?.toLowerCase().includes(search.toLowerCase())))} size="small" scroll={{ x: 1340 }} pagination={{ pageSize: 15, showSizeChanger: false }} columns={[
      { title: '账号', dataIndex: 'username', width: 120, render: (value: string) => value || '—' },
      { title: '姓名', dataIndex: 'displayName', width: 100, render: (value: string) => value || '—' },
      { title: '手机号', dataIndex: 'phone', width: 145, render: (value: string) => value || '—' },
      { title: '邮箱', dataIndex: 'email', width: 185, render: (value: string) => value || '—' },
      { title: '公司', dataIndex: 'company', width: 120, render: (value: string) => value || '—' },
      { title: '部门', dataIndex: 'department', width: 120, render: (value: string) => value || '—' },
      { title: '科室/组', dataIndex: 'section', width: 120, render: (value: string) => value || '—' },
      { title: '岗位', dataIndex: 'position', width: 100, render: (value: string) => value || '—' },
      { title: '角色', dataIndex: 'roleIds', width: 150, render: (ids: string[] = []) => ids.length ? <Space size={[4, 4]} wrap>{ids.map(id => <Tag key={id}>{roles.find(role => role.id === id)?.name || id}</Tag>)}</Space> : '—' },
      { title: '状态', dataIndex: 'disabled', width: 80, render: (disabled: boolean) => <Tag color={disabled ? 'default' : 'green'}>{disabled ? '已停用' : '正常'}</Tag> },
      { title: '操作', width: 80, fixed: 'right', render: (_, user) => <Button type="link" size="small" onClick={() => setEditing(user)}>编辑</Button> },
    ]} />
    {editing && <UserEditor api={api} user={editing} currentUser={currentUser} roles={roles} onClose={() => setEditing(undefined)} onSaved={async () => { await load(); await onChanged(); }} />}
  </div>;
}

