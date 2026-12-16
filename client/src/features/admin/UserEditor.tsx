import { useEffect, useState } from 'react';
import { App, Button, Checkbox, Collapse, Modal, Form, Input, Select, Space, Spin, Tooltip } from 'antd';
import { CopyOutlined, ReloadOutlined } from '@ant-design/icons';
import type { Api, User } from '../../lib/api';
import { Failure } from '../../components/Feedback';
import { profileGroups, profileKeys, profileValues, userPatch } from './user-profile';
import './user-profile.css';

function randomPassword() {
  // 64 characters: six independent random bits per character.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = new Uint8Array(20);
  for (;;) {
    crypto.getRandomValues(bytes);
    const value = Array.from(bytes, byte => alphabet[byte & 63]).join('');
    if (/[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value) && /[-_]/.test(value)) return value;
  }
}

function InitialPassword({ id, value = '', onChange }: {
  id?: string;
  value?: string;
  onChange?: (value: string) => void;
}) {
  const { message } = App.useApp();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      void message.success('密码已复制');
    } catch {
      void message.error('复制失败，请手动复制密码');
    }
  };
  return <Space.Compact block>
    <Input.Password id={id} aria-label="初始密码" autoComplete="new-password" value={value}
      onChange={event => onChange?.(event.target.value)} style={{ minWidth: 0, flex: 1 }} />
    <Button icon={<ReloadOutlined />} aria-label="随机生成密码" onClick={() => onChange?.(randomPassword())}>随机生成</Button>
    <Tooltip title="复制密码">
      <Button aria-label="复制密码" icon={<CopyOutlined />} disabled={!value} onClick={() => void copy()} />
    </Tooltip>
  </Space.Compact>;
}

export function UserEditor({ api, user, currentUser, onClose, onSaved, prefill }: { api: Api; user: User | 'new'; currentUser: User; onClose(): void; onSaved(saved: User): void | Promise<void>; prefill?: { fields: Record<string, string>; roleNames: string[] } }) {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [original, setOriginal] = useState<User>();
  const [loading, setLoading] = useState(user !== 'new');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [roleOptions, setRoleOptions] = useState<{ id: string; name: string }[]>([]);
  const [rolesLoading, setRolesLoading] = useState(!!prefill?.roleNames.length);
  const [missingRoles, setMissingRoles] = useState<string[]>([]);
  const isNew = user === 'new';
  const self = !isNew && user.id === currentUser.id;
  const editingId = isNew ? undefined : user.id;
  useEffect(() => {
    const controller = new AbortController();
    if (!editingId) {
      form.setFieldsValue({ ...Object.fromEntries(profileKeys.map(key => [key, ''])), position: '员工', disabled: false, ...prefill?.fields });
      if (!prefill?.roleNames.length) return;
      api.request<{ items: { id: string; name: string }[] }>('/api/v1/configs?kind=role', { signal: controller.signal }).then(({ items }) => {
        if (controller.signal.aborted) return;
        setRoleOptions(items);
        const missing: string[] = [];
        const roleIds = prefill.roleNames.flatMap(name => {
          const matches = items.filter(item => item.name === name);
          if (matches.length !== 1) { missing.push(name); return []; }
          return [matches[0].id];
        });
        form.setFieldValue('roleIds', roleIds);
        setMissingRoles(missing);
      }).catch(cause => {
        if (!controller.signal.aborted) {
          setError(cause);
          setMissingRoles(prefill.roleNames);
        }
      }).finally(() => { if (!controller.signal.aborted) setRolesLoading(false); });
      return () => controller.abort();
    }
    setLoading(true);
    api.request<User>(`/api/v1/users/${encodeURIComponent(editingId)}`, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) { setOriginal(value); form.setFieldsValue(profileValues(value)); }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, form, editingId, prefill]);
  const save = async () => {
    if (saving || loading || rolesLoading || missingRoles.length) return;
    let values: Record<string, unknown>;
    try { values = await form.validateFields(); }
    catch { return; }
    if (!isNew && !original) return;
    const body = isNew ? values : userPatch(original!, values, !self);
    if (!Object.keys(body).length) { onClose(); return; }
    setSaving(true); setError(undefined);
    try {
      const saved = await api.request<User>(isNew ? '/api/v1/users' : `/api/v1/users/${encodeURIComponent(original!.id)}`, { method: isNew ? 'POST' : 'PATCH', body });
      message.success('用户资料已保存'); await onSaved(saved); onClose();
    } catch (cause) { setError(cause); }
    finally { setSaving(false); }
  };
  return <Modal title={isNew ? '新建用户' : self ? '个人资料' : '编辑用户'} open width={880} onCancel={onClose} className="user-profile-modal" okText="保存" cancelText="取消" confirmLoading={saving} okButtonProps={{ disabled: loading || rolesLoading || !!missingRoles.length || (!isNew && !original) }} onOk={() => void save()} styles={{ body: { maxHeight: 'min(640px, 70vh)', overflowY: 'auto', paddingRight: 8 } }}>
    <Failure error={error} />
    <Spin spinning={loading}><Form form={form} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }} name="user-profile" disabled={saving || loading} onFinish={() => void save()}>
      <div className="user-profile-grid">
        <Form.Item name="username" label="账号" rules={[{ required: true }]}><Input disabled={!isNew} autoComplete="off" /></Form.Item>
        {isNew && <Form.Item name="password" label="初始密码" rules={[{ required: true }, { min: 12, max: 256, message: '请输入 12–256 个字符' }]}><InitialPassword /></Form.Item>}
        {isNew && !!prefill?.roleNames.length && <Form.Item name="roleIds" label="角色" validateStatus={missingRoles.length ? 'error' : undefined} help={missingRoles.length ? `请核对角色：${missingRoles.join('、')}` : undefined}>
          <Select mode="multiple" loading={rolesLoading} options={roleOptions.map(role => ({ value: role.id, label: role.name }))} onChange={() => setMissingRoles([])} />
        </Form.Item>}
        {!self && <Form.Item name="disabled" label="状态" valuePropName="checked"><Checkbox>停用账号</Checkbox></Form.Item>}
      </div>
      <Collapse ghost defaultActiveKey={['basic', 'organization']} items={profileGroups.map(group => ({ key: group.key, label: group.label, forceRender: true, children: <div className="user-profile-grid">{group.fields.map(field => <Form.Item key={field.key} name={field.key} label={field.label} rules={[{ max: field.max }, ...(field.key === 'email' ? [{ type: 'email' as const, message: '请输入有效的邮箱' }] : [])]}><Input disabled={self && original?.protectedProfileFields?.includes(field.key) || undefined} type={field.key === 'phone' ? 'tel' : field.key === 'email' ? 'email' : 'text'} maxLength={field.max} /></Form.Item>)}</div> }))} />
    </Form></Spin>
  </Modal>;
}
