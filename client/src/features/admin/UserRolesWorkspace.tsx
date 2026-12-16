import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Button, Checkbox, Input, type TableProps } from 'antd';
import { ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { isAccessDenied, type Api, type User } from '../../lib/api';
import { Failure, ListLoadFailure } from '../../components/Feedback';
import { usePageVisible } from '../../lib/page-visibility';
import { FilterField } from '../../components/FilterField';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import type { RoleBody, SharedConfig } from '../config/types';
import './access.css';

const userName = (user: User) => user.displayName || user.username;

export function UserRolesWorkspace({ api, currentUser }: { api: Api; currentUser: User }) {
  const { message, modal } = App.useApp();
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<SharedConfig<RoleBody>[]>([]);
  const [drafts, setDrafts] = useState<Map<string, string[]>>(new Map());
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const visiblePage = usePageVisible();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const load = useCallback(() => {
    if (pending.current) return pending.current;
    setLoading(true); setError(undefined);
    const request = Promise.all([
      api.request<{ items: User[] }>('/api/v1/users'),
      api.request<{ items: SharedConfig<RoleBody>[] }>('/api/v1/configs?kind=role'),
    ]).then(([accounts, assignments]) => {
      setUsers(accounts.items);
      setRoles(assignments.items);
      setDrafts(new Map());
    }).catch(cause => {
      if (isAccessDenied(cause)) {
        setRoles([]);
        setUsers([]);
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
    modal.confirm({ title: '放弃未保存的角色分配？', okText: '放弃更改', cancelText: '继续编辑', onOk: () => load() });
  };

  const save = async () => {
    const saved = new Map<string, string[]>();
    let failure: unknown;
    setSaving(true); setError(undefined);
    try {
      for (const user of users) {
        const roleIds = drafts.get(user.id);
        if (!roleIds || user.id === currentUser.id) continue;
        try {
          await api.request(`/api/v1/users/${encodeURIComponent(user.id)}/roles`, {
            method: 'PUT', body: { roleIds, expectedRoleIds: user.roleIds || [] },
          });
          saved.set(user.id, roleIds);
        } catch (cause) {
          failure ??= cause;
        }
      }
      setUsers(previous => previous.map(user => saved.has(user.id) ? { ...user, roleIds: saved.get(user.id) } : user));
      setDrafts(previous => new Map([...previous].filter(([id]) => !saved.has(id))));
      if (failure) {
        setError(failure);
        if (saved.size) message.warning(`已保存 ${saved.size} 位用户的角色，其余更改仍可保存`);
      } else {
        message.success('用户角色已保存');
      }
    } finally {
      setSaving(false);
    }
  };

  const busy = loading || saving;
  const query = search.trim().toLowerCase();
  const visible = users.filter(user => [user.displayName, user.position, user.username].some(value => value?.toLowerCase().includes(query)));
  const editable = visible.filter(user => user.id !== currentUser.id);
  const checked = (user: User, roleId: string) => (drafts.get(user.id) ?? user.roleIds ?? []).includes(roleId);
  const setRole = (accounts: User[], roleId: string, assigned: boolean) => {
    setDrafts(previous => {
      const next = new Map(previous);
      for (const user of accounts) {
        const original = user.roleIds ?? [];
        const roles = new Set(next.get(user.id) ?? original);
        if (assigned) roles.add(roleId);
        else roles.delete(roleId);
        if (roles.size === original.length && original.every(id => roles.has(id))) next.delete(user.id);
        else next.set(user.id, [...roles]);
      }
      return next;
    });
  };

  const columns: NonNullable<TableProps<User>['columns']> = [
    { key: 'name', title: '姓名', fixed: 'left', width: 128, ellipsis: true, render: (_, user) => userName(user) },
    { key: 'position', title: '岗位', dataIndex: 'position', fixed: 'left', width: 112, ellipsis: true, render: (value: string) => value || '—' },
    ...roles.map(role => {
      const count = editable.filter(user => checked(user, role.id)).length;
      const allChecked = editable.length > 0 && count === editable.length;
      const partial = count > 0 && !allChecked;
      return {
        key: role.id,
        title: <span className="role-column-heading">
          <span title={role.body.enabled === false ? `${role.name}（停用）` : role.name}>{role.name}</span>
          <Checkbox aria-label={`全选：${role.name}`} aria-checked={partial ? 'mixed' : allChecked}
            checked={allChecked} indeterminate={partial} disabled={busy || !editable.length}
            onChange={event => setRole(editable, role.id, event.target.checked)} />
        </span>,
        width: 144,
        align: 'center' as const,
        render: (_: unknown, user: User) => <Checkbox aria-label={`${userName(user)}：${role.name}`} checked={checked(user, role.id)}
          disabled={busy || user.id === currentUser.id} onChange={event => setRole([user], role.id, event.target.checked)} />,
      };
    }),
  ];

  return <div className="workspace-stack user-role-matrix">
    <div className="toolbar">
      <FilterField label="用户"><Input.Search allowClear placeholder="查找用户" aria-label="查找用户" value={search} onChange={event => setSearch(event.target.value)} className="search-input" /></FilterField>
      <div className="toolbar-spacer" />
      <Button icon={<ReloadOutlined />} loading={loading} disabled={saving} onClick={refresh}>刷新</Button>
      <Button type="primary" icon={<SaveOutlined />} loading={saving} disabled={!drafts.size || loading} onClick={() => void save()}>保存分配</Button>
    </div>
    {visiblePage && <Failure error={error} retry={drafts.size ? undefined : refresh} />}
    <WorkspaceTable rowKey="id" size="small" bordered loading={loading} columns={columns} dataSource={visible}
      pagination={false} scroll={{ x: 240 + roles.length * 144 }} locale={{ emptyText: error && !users.length ? <ListLoadFailure title="用户角色加载失败" retry={refresh} /> : '没有匹配的用户' }} />
  </div>;
}
