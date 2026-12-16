import { usePageVisible } from '../../lib/page-visibility';
import { WorkspaceTable } from '../../components/WorkspaceTable';
import { FilterField } from '../../components/FilterField';
import { useCallback, useEffect, useRef, useState } from 'react';
import { App, Button, Form, Input, Modal, Popconfirm, Select, Space } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { isAccessDenied, errorMessage, type Api } from '../../lib/api';
import { dateTime, Failure, ListLoadFailure } from '../../components/Feedback';

type Connection = { id: string; name: string; fileId: string; createdAt: string };
type DataFile = { id: string; name: string; kind: string };
export function ConnectionsWorkspace({ api }: { api: Api }) {
  const { message } = App.useApp();
  const [items, setItems] = useState<Connection[]>([]);
  const [files, setFiles] = useState<DataFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<unknown>();
  const [editing, setEditing] = useState<Connection | 'new'>();
  const [form] = Form.useForm();
  const visible = usePageVisible();
  const listRequest = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    setBusy(true);
    setError(undefined);
    try {
      const [connections, dataFiles] = await Promise.all([
        api.request<{ items: Connection[] }>('/api/v1/connections', { signal: request.signal }),
        api.request<{ items: DataFile[] }>('/api/v1/data-files', { signal: request.signal }),
      ]);
      if (request.signal.aborted) return;
      setItems(connections.items); setFiles(dataFiles.items);
    } catch (cause) {
      if (request.signal.aborted) return;
      if (isAccessDenied(cause)) { setItems([]); setFiles([]); }
      setError(cause);
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }, [api]);
  useEffect(() => {
    void load();
    return () => listRequest.current?.abort();
  }, [load]);
  const applyChange = (id: string, saved?: Connection) => {
    listRequest.current?.abort();
    setBusy(false);
    setItems(rows => {
      if (!saved) return rows.filter(row => row.id !== id);
      return rows.some(row => row.id === id) ? rows.map(row => row.id === id ? saved : row) : [saved, ...rows];
    });
  };
  const edit = (item: Connection | 'new') => { setEditing(item); form.resetFields(); if (item !== 'new') form.setFieldsValue(item); };
  const save = async () => { const values = await form.validateFields(); setSaving(true); try {
    const saved = await api.request<Connection>(editing === 'new' ? '/api/v1/connections' : `/api/v1/connections/${encodeURIComponent((editing as Connection).id)}`, { method: editing === 'new' ? 'POST' : 'PATCH', body: values });
    applyChange(saved.id, saved);
    setEditing(undefined); message.success('连接已保存');
  } catch (cause) { message.error(errorMessage(cause)); } finally { setSaving(false); } };
  const remove = async (item: Connection) => { try { await api.request(`/api/v1/connections/${encodeURIComponent(item.id)}`, { method: 'DELETE' }); applyChange(item.id); message.success('连接已解绑'); } catch (cause) { message.error(errorMessage(cause)); } };
  return <div className="workspace-stack">
    <div className="toolbar"><FilterField label="连接名称"><Input.Search placeholder="查找连接" aria-label="查找连接" allowClear value={search} onChange={event => setSearch(event.target.value)} className="search-input" /></FilterField><div className="toolbar-spacer" /><Button aria-label="刷新" icon={<ReloadOutlined />} loading={busy} onClick={() => void load()}>刷新</Button><Button type="primary" icon={<PlusOutlined />} onClick={() => edit('new')}>登记连接</Button></div>
    {visible && <Failure error={error} retry={load} />}
    <WorkspaceTable rowKey="id" size="small" loading={busy} locale={error && !items.length ? { emptyText: <ListLoadFailure title="连接列表加载失败" retry={load} /> } : undefined} dataSource={items.filter(item => item.name.includes(search))} scroll={{ x: 740 }} columns={[
      { title: '连接名称', dataIndex: 'name' }, { title: '数据库文件', dataIndex: 'fileId', render: (id: string) => files.find(file => file.id === id)?.name || id },
      { title: '创建时间', dataIndex: 'createdAt', render: dateTime, width: 190 },
      { title: '操作', width: 150, render: (_, item) => <Space><Button type="link" size="small" onClick={() => edit(item)}>重命名</Button><Popconfirm title="解绑此连接？" description="数据库文件会保留，引用此连接的查询将不可用。" onConfirm={() => remove(item)}><Button type="link" danger size="small">解绑</Button></Popconfirm></Space> },
    ]} />
    <Modal title={editing === 'new' ? '登记连接' : '重命名连接'} open={!!editing} onCancel={() => setEditing(undefined)} onOk={() => void save()} confirmLoading={saving} destroyOnHidden>
      <Form form={form} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }}><Form.Item name="name" label="连接名称" rules={[{ required: true }]}><Input /></Form.Item>
        {editing === 'new' && <Form.Item name="fileId" label="数据库文件" rules={[{ required: true }]}><Select options={files.filter(file => file.kind === 'business').map(file => ({ value: file.id, label: file.name }))} /></Form.Item>}
      </Form>
    </Modal>
  </div>;
}
