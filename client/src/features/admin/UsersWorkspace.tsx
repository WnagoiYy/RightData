import { WorkspaceTable } from '../../components/WorkspaceTable';
import { FilterField } from '../../components/FilterField';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Tag } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import type { Api, User } from '../../lib/api';
import { Failure } from '../../components/Feedback';

import { UserEditor } from './UserEditor';
import { usePageVisible } from '../../lib/page-visibility';
import { useAgentPage } from '../agent/page-actions';
import { objectOf } from '../agent/workflow-draft';
import { profileKeys } from './user-profile';

export function UsersWorkspace({ api, currentUser, onChanged }: { api: Api; currentUser: User; onChanged(): void | Promise<void> }) {
  const [users, setUsers] = useState<User[]>([]);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [editing, setEditing] = useState<User | 'new'>();
  const [prefill, setPrefill] = useState<{ fields: Record<string, string>; roleNames: string[] }>();
  const visible = usePageVisible();
  const draftVersion = useRef(0);
  const pendingLoad = useRef<Promise<void> | undefined>(undefined);
  const load = useCallback(() => {
    if (pendingLoad.current) return pendingLoad.current;
    setBusy(true); setError(undefined);
    const pending = (async () => {
      try {
        const list = await api.request<{ items: User[] }>('/api/v1/users');
        setUsers(list.items);
      } catch (cause) { setUsers([]); setError(cause); }
      finally { setBusy(false); }
    })();
    pendingLoad.current = pending;
    void pending.finally(() => { if (pendingLoad.current === pending) pendingLoad.current = undefined; });
    return pending;
  }, [api]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { draftVersion.current++; }, [editing]);
  useAgentPage('users', visible && (currentUser.permissions.includes('*') || currentUser.permissions.includes('users.manage')) ? {
    snapshot: () => ({ actionsAvailable: !editing, draftVersion: draftVersion.current }),
    apply: (name, args) => {
      const record = objectOf(args);
      if (name !== 'prefill_user' || editing || !record) return { ok: false, message: '当前用户表单不可预填' };
      const fields = Object.fromEntries(['username', ...profileKeys].flatMap(key => {
        const value = record[key];
        return typeof value === 'string' && value.trim() ? [[key, value.trim().slice(0, 256)]] : [];
      }));
      const roleNames = Array.isArray(record.roleNames)
        ? [...new Set(record.roleNames.filter((value): value is string => typeof value === 'string').map(value => value.trim()).filter(Boolean))].slice(0, 20)
        : [];
      if (!Object.keys(fields).length && !roleNames.length) return { ok: false, message: '缺少要填写的用户资料' };
      draftVersion.current++;
      setPrefill({ fields, roleNames });
      setEditing('new');
      return { ok: true, message: '已预填新建用户表单，需填初始密码、核对角色并保存' };
    },
  } : undefined);
  return <div className="workspace-stack">
    <div className="toolbar"><FilterField label="用户"><Input.Search allowClear placeholder="查找用户" aria-label="查找用户" value={search} onChange={event => setSearch(event.target.value)} className="search-input" /></FilterField><div className="toolbar-spacer" /><Button icon={<ReloadOutlined />} onClick={() => void load()} loading={busy}>刷新</Button><Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing('new')}>新建用户</Button></div>
    <Failure error={error} retry={() => void load()} />
    <WorkspaceTable rowKey="id" loading={busy} dataSource={users.filter(user => [user.username, user.displayName, user.phone, user.email, user.company, user.department, user.section, user.position].some(value => value?.toLowerCase().includes(search.toLowerCase())))} size="small" scroll={{ x: 1170 }} pagination={{ pageSize: 15, showSizeChanger: false }} columns={[
      { title: '账号', dataIndex: 'username', width: 120, render: (value: string) => value || '—' },
      { title: '姓名', dataIndex: 'displayName', width: 100, render: (value: string) => value || '—' },
      { title: '手机号', dataIndex: 'phone', width: 145, render: (value: string) => value || '—' },
      { title: '邮箱', dataIndex: 'email', width: 185, render: (value: string) => value || '—' },
      { title: '公司', dataIndex: 'company', width: 120, render: (value: string) => value || '—' },
      { title: '部门', dataIndex: 'department', width: 120, render: (value: string) => value || '—' },
      { title: '科室/组', dataIndex: 'section', width: 120, render: (value: string) => value || '—' },
      { title: '岗位', dataIndex: 'position', width: 100, render: (value: string) => value || '—' },
      { title: '状态', dataIndex: 'disabled', width: 80, render: (disabled: boolean) => <Tag color={disabled ? 'default' : 'green'}>{disabled ? '已停用' : '正常'}</Tag> },
      { title: '操作', width: 80, fixed: 'right', render: (_, user) => <Button type="link" size="small" onClick={() => setEditing(user)}>编辑</Button> },
    ]} />
    {editing && <UserEditor api={api} user={editing} currentUser={currentUser} prefill={prefill} onClose={() => {
      setEditing(undefined);
      setPrefill(undefined);
    }} onSaved={async () => { await load(); await onChanged(); }} />}
  </div>;
}

