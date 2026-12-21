import { ResourceBrowser, recordRecent } from '../../components/ResourceBrowser';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useEventCallback } from '../../lib/use-event-callback';
import { AccountOverlay } from '../../lib/page-visibility';
import { listen } from '@tauri-apps/api/event';
import { App, Button, Form, Input, Modal, Popconfirm, Rate, Select, Space, Tag, Tooltip } from 'antd';
import { ArrowLeftOutlined, DeleteOutlined, EditOutlined, LinkOutlined, PlusOutlined } from '@ant-design/icons';
import { errorMessage, hasPermission, native, type Api, type User } from '../../lib/api';
import './online-links.css';

const stripLinkWhitespace = (value: string) => value.replace(/[\s\u0085]/g, '');

type OnlineLink = {
  id: string;
  name: string;
  url: string;
  passwordConfigured: boolean;
  tags: string[];
  rating: number;
  ownerId: string;
  ownerName: string;
  createdAt: string;
  updatedAt: string;
  version: number;
};
type Bounds = { x: number; y: number; width: number; height: number };

export function OnlineLinksWorkspace({ api, user, permissions, active = true }: { api: Api; user: User; permissions: string[]; active?: boolean }) {
  const covered = useContext(AccountOverlay);
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const { message, notification, modal } = App.useApp();
  const [folderId,setFolderId]=useState('')
  const [revision,refresh]=useState(0)
  const [editing, setEditing] = useState<OnlineLink>();
  const [editorOpen, setEditorOpen] = useState(false);
  const [opened, setOpened] = useState<OnlineLink>();
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const hostRef = useRef<HTMLDivElement>(null);
  const embeddedRef = useRef(false);
  const openingRef = useRef(false);
  const openGeneration = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const resizeFrame = useRef<number | undefined>(undefined);
  const lastBounds = useRef<Bounds | undefined>(undefined);
  const admin = hasPermission(permissions, '*');

  const readBounds = useCallback((): Bounds | undefined => {
    const host = hostRef.current;
    if (!host) return undefined;
    const rect = host.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return undefined;
    return { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height };
  }, []);
  const resize = useCallback(async (bounds = readBounds()) => {
    if (!embeddedRef.current || !bounds) return;
    const previous = lastBounds.current;
    if (previous && Object.keys(bounds).every(key => previous[key as keyof Bounds] === bounds[key as keyof Bounds])) return;
    lastBounds.current = bounds;
    try { await native('online_link_resize', { bounds }); } catch { /* route changes can close the child at the same time */ }
  }, [readBounds]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!embeddedRef.current || resizeFrame.current !== undefined) return;
      resizeFrame.current = window.requestAnimationFrame(() => { resizeFrame.current = undefined; void resize(); });
    });
    observer.observe(host);
    return () => { observer.disconnect(); if (resizeFrame.current !== undefined) window.cancelAnimationFrame(resizeFrame.current); };
  }, [resize, opened?.id]);

  useEffect(() => {
    if (!embeddedRef.current) {
      if (!active && opened) {
        openGeneration.current++;
        setOpened(undefined);
      }
      return;
    }
    lastBounds.current = undefined;
    const visible = active && !!opened && !covered;
    void native('online_link_set_visible', { visible }).catch(() => {});
    if (visible) void resize();
  }, [active, covered, opened, resize]);

  useEffect(() => () => { openGeneration.current++; if (!embeddedRef.current) return; embeddedRef.current = false; void native('online_link_close').catch(() => {}); }, []);

  const open = useEventCallback(async (item: OnlineLink) => {
    if (openingRef.current || !activeRef.current) return;
    openingRef.current = true;
    const generation = ++openGeneration.current;
    setOpened(item);
    try {
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      if (generation !== openGeneration.current || !activeRef.current) return;
      const bounds = readBounds();
      if (!bounds) throw new Error('在线链接内容区尚未就绪');
      await native('online_link_open', { request: { id: item.id, url: item.url, bounds } });
      if (generation !== openGeneration.current || !activeRef.current) {
        await native('online_link_close').catch(() => {});
        return;
      }
      recordRecent(api,'online-links',item.id); embeddedRef.current = true; lastBounds.current = bounds; void resize(bounds);
      if (!coveredRef.current) await native('online_link_set_visible', { visible: true });
    } catch (cause) {
      embeddedRef.current = false; lastBounds.current = undefined;
      await native('online_link_close').catch(() => {});
      if (generation === openGeneration.current && activeRef.current) {
        setOpened(undefined);
        notification.error({ key: 'online-link-open', title: errorMessage(cause), placement: 'bottomRight' });
      }
    }
    finally { openingRef.current = false; }
  });
  const close = useCallback(async () => {
    openGeneration.current++;
    embeddedRef.current = false; setOpened(undefined); lastBounds.current = undefined;
    await native('online_link_reset').catch(() => {});
  }, []);
  useEffect(() => {
    if (!active || !opened) return;
    let alive = true;
    const listener = listen('online-link-back', () => {
      if (alive && activeRef.current && embeddedRef.current) void close();
    });
    return () => { alive = false; void listener.then(stop => stop()).catch(() => {}); };
  }, [active, opened, close]);
  const save = async () => {
    if (saving) return;
    const values = await form.validateFields().catch(() => undefined);
    if (!values) return;
    setSaving(true);
    try {
      const payload = { name: values.name, url: values.url, tags: values.tags || [], rating: values.rating || 0, ...(values.password ? { password: values.password } : {}) };
      const body = editing ? { ...payload, version: editing.version } : { ...payload, folderId };
      const submit = (duplicatePolicy: 'prompt' | 'allow') => api.request<{
        id?: string; duplicates?: Pick<OnlineLink, 'name' | 'url'>[];
      }>(editing ? `/api/v1/online-links/${encodeURIComponent(editing.id)}` : '/api/v1/online-links', {
        method: editing ? 'PUT' : 'POST', body: { ...body, duplicatePolicy },
      });
      let result = await submit('prompt');
      if (result.duplicates?.length) {
        const confirmed = await modal.confirm({
          centered: true, width: 580, title: '已存在相同地址的链接',
          okText: editing ? '仍然保存' : '仍然添加', cancelText: '返回修改',
          content: <div style={{ overflowWrap: 'anywhere', maxHeight: '50vh', overflowY: 'auto' }}>
            {result.duplicates.map((item, index) => <div key={index} style={{ marginBottom: 12 }}>
              <strong>{item.name}</strong><div>{item.url}</div>
            </div>)}
            <strong>本次链接</strong><div>{payload.url}</div>
          </div>,
        });
        if (!confirmed) return;
        result = await submit('allow');
      }
      if (!result.id) throw new Error('链接未保存');
      refresh(v=>v+1);
      setEditing(undefined); setEditorOpen(false); form.resetFields(); message.success(editing ? '在线链接已保存' : '在线链接已创建');
    } catch (cause) { message.error(errorMessage(cause)); }
    finally { setSaving(false); }
  };
  const remove = useEventCallback(async (item: OnlineLink) => {
    try { await api.request(`/api/v1/online-links/${encodeURIComponent(item.id)}`, { method: 'DELETE' }); refresh(v=>v+1); message.success('在线链接已删除'); }
    catch (cause) { message.error(errorMessage(cause)); }
  });
  // Visibility and editor changes do not affect the list.
  const listing = useMemo(() => {
    const canManage = (item: OnlineLink) => admin || item.ownerId === user.id;
    return (
      <ResourceBrowser<OnlineLink> kind="online-links" api={api} user={user} revision={revision} onParent={setFolderId} searchLabel="查找在线链接" nameTitle="名称"
        create={<Button aria-label="新建链接" type="primary" icon={<PlusOutlined />} onClick={() => { setEditing(undefined); form.resetFields(); form.setFieldsValue({ rating: 0, tags: [] }); setEditorOpen(true); }}>新建链接</Button>}
        nameCell={item=><Space><LinkOutlined className="muted"/>{item.name}</Space>}
        columns={[
          { title: '链接', dataIndex: 'url', width: 300, ellipsis: true, render: (value: string, item) => <Tooltip title={value}>
            <a href={value} className="online-link-url" onClick={event => { event.preventDefault(); void open(item); }}>{value}</a>
          </Tooltip> },
          { title: '密码', dataIndex: 'passwordConfigured', width: 90, align: 'center', render: (value: boolean) => value ? <Tag color="green">已设置</Tag> : <span className="muted">未设置</span> },
          { title: '标签', dataIndex: 'tags', width: 190, render: (values: string[]) => <Space size={[4, 2]} wrap>{values.map(value => <Tag key={value}>{value}</Tag>)}</Space> },
          { title: '星级', dataIndex: 'rating', width: 130, align: 'center', render: (value: number) => <Rate disabled value={value} count={5} /> },
        ]}
        actions={item=><Space size={2}><Button type="link" size="small" onClick={() => void open(item)}>打开</Button>{canManage(item) && <><Button type="link" size="small" icon={<EditOutlined />} onClick={() => { setEditing(item); form.setFieldsValue({ name: item.name, url: item.url, tags: item.tags, rating: item.rating, password: '' }); setEditorOpen(true); }}>编辑</Button><Popconfirm title={`删除“${item.name}”？`} onConfirm={() => void remove(item)}><Button type="link" danger size="small" icon={<DeleteOutlined />}>删除</Button></Popconfirm></>}</Space>}/>
    );
  }, [admin, api, form, open, remove, revision, user]);
  if (opened) {
    return <div className={`online-links-workspace${active ? ' is-active' : ''}`}>
      <div ref={hostRef} className="online-link-embed-host" aria-label={`${opened.name}内容区`}>
        <Button className="online-link-back" shape="circle" aria-label="返回在线链接" title="返回在线链接" icon={<ArrowLeftOutlined />} onClick={() => void close()} />
      </div>
    </div>;
  }

  return <div className={`online-links-workspace${active ? ' is-active' : ''}`}>
    {listing}
    <Modal title={editing?.id ? '编辑在线链接' : '新建在线链接'} open={editorOpen} onCancel={() => { setEditorOpen(false); setEditing(undefined); form.resetFields(); }} onOk={() => void save()} confirmLoading={saving} destroyOnHidden>
      <Form form={form} layout="horizontal" labelCol={{ flex: '82px' }} wrapperCol={{ flex: 1 }}>
        <Form.Item name="name" label="名称" normalize={editing ? undefined : stripLinkWhitespace} rules={[{ required: true, message: '请输入名称' }]}><Input maxLength={200} /></Form.Item>
        <Form.Item name="url" label="链接" normalize={stripLinkWhitespace} rules={[{ required: true, type: 'url', message: '请输入有效链接' }]}><Input placeholder="https://..." /></Form.Item>
        <Form.Item name="password" label="密码"><Input.Password autoComplete="new-password" placeholder={editing?.id ? '留空保持原密码' : '可选'} /></Form.Item>
        <Form.Item name="tags" label="标签"><Select mode="tags" tokenSeparators={[',', '，']} placeholder="输入后回车" /></Form.Item>
        <Form.Item name="rating" label="星级"><Rate count={5} /></Form.Item>
      </Form>
    </Modal>
  </div>;
}
