import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Descriptions, Form, Input, Modal, Space, Switch, Tag } from 'antd';
import { ApiError, native, type ConnectionSettings, type TransportState } from '../lib/api';
import { Failure } from './Feedback';
import { decodeConnectionAddress, encodeConnectionAddress, validateConnectionAddress } from '../lib/connection-address';

const encodedSettings = (settings: ConnectionSettings): ConnectionSettings => ({ ...settings, serverUrl: encodeConnectionAddress(settings.serverUrl), discoveryUrl: encodeConnectionAddress(settings.discoveryUrl || '') });
const addressRule = { validator: async (_: unknown, value?: string) => { validateConnectionAddress(value); } };
type NetworkService = { running: boolean; enabled: boolean; autoStart: boolean; deviceId: string; mode: string; ready: boolean };
export function ConnectionDialog({ open, state, onClose, onChange, beforeChange }: { open: boolean; state?: TransportState; onClose: () => void; onChange: (state: TransportState) => void; beforeChange?: () => Promise<void> }) {
  const startupLabel = /Macintosh|Mac OS X/.test(navigator.userAgent) ? '登录时启动' : '开机启动';
  const [form] = Form.useForm<ConnectionSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [service, setService] = useState<NetworkService>();
  const [serviceError, setServiceError] = useState<unknown>();
  const [serviceBusy, setServiceBusy] = useState(false);
  const formInitialized = useRef(false);
  useEffect(() => { let active = true; if (open) { setServiceError(undefined); void native<NetworkService>('network_service_get_state').then(value => { if (active) setService(value); }).catch(cause => { if (active) { setService(undefined); setServiceError(cause); } }); } return () => { active = false; }; }, [open]);
  const changeService = async (command: string, request: Record<string, boolean>) => {
    setServiceBusy(true); setServiceError(undefined);
    try { await beforeChange?.(); setService(await native<NetworkService>(command, { request })); onChange(await native<TransportState>('transport_get_state')); }
    catch (cause) { setServiceError(cause); }
    finally { setServiceBusy(false); }
  };
  useEffect(() => {
    if (!open) { formInitialized.current = false; return; }
    if (!formInitialized.current && state) { form.setFieldsValue(encodedSettings(state.settings)); setError(undefined); formInitialized.current = true; }
  }, [open, state, form]);
  const save = async (rebindInstance = false) => {
    let values: ConnectionSettings;
    try { values = await form.validateFields(); } catch { return; }
    setBusy(true); setError(undefined);
    try { await beforeChange?.(); const result = await native<TransportState>('transport_configure', { request: { ...values, serverUrl: decodeConnectionAddress(values.serverUrl), discoveryUrl: decodeConnectionAddress(values.discoveryUrl || '') || undefined, rebindInstance } }); onChange(result); onClose(); }
    catch (cause) { setError(cause); }
    finally { setBusy(false); }
  };
  return <Modal title="连接设置" open={open} onCancel={onClose} destroyOnHidden footer={<Space><Button onClick={onClose}>取消</Button><Button type="primary" loading={busy} onClick={() => void save()}>保存并连接</Button></Space>}>
    <Form form={form} layout="horizontal" labelCol={{ flex: '104px' }} wrapperCol={{ flex: 1 }} className="connection-form">
      <Form.Item name="serverUrl" label="服务端地址" rules={[{ required: true, whitespace: true, message: '请输入服务端地址' }, addressRule]}><Input placeholder="rd1:…" autoComplete="off" spellCheck={false} onBlur={() => { try { form.setFieldValue('serverUrl', encodeConnectionAddress(form.getFieldValue('serverUrl') || '')); } catch { /* Keep invalid input for field validation. */ } }} /></Form.Item>
      <Form.Item name="discoveryUrl" label="节点发现地址" rules={[addressRule]}><Input placeholder="rd1:…" autoComplete="off" spellCheck={false} onBlur={() => { try { form.setFieldValue('discoveryUrl', encodeConnectionAddress(form.getFieldValue('discoveryUrl') || '')); } catch { /* Keep invalid input for field validation. */ } }} /></Form.Item>
      <Form.Item name="allowPublicRelay" valuePropName="checked"><Checkbox>允许公网业务中继</Checkbox></Form.Item>
    </Form>
    {state?.connection && <Descriptions size="small" column={1} items={[
      { key: 'status', label: '当前连接', children: <Tag color={state.connection.ready ? 'green' : 'default'}>{state.connection.mode === 'direct' && state.connection.ready ? '内网直连' : state.connection.mode === 'peer' ? '内网节点中转' : '未连接'}</Tag> },
      ...(state.connection.instanceId ? [{ key: 'instance', label: '服务实例', children: <span className="mono">{state.connection.instanceId}</span> }] : []),
    ]} />}
    <Failure error={!error ? state?.connection.lastError : undefined} />
    {service && <Descriptions size="small" column={1} items={[
      { key: 'service', label: '本机网络服务', children: <Space><Tag color={service.enabled ? 'green' : 'default'}>{service.enabled ? '运行中' : '已暂停'}</Tag><Button size="small" loading={serviceBusy} onClick={() => void changeService('network_service_set_enabled', { enabled: !service.enabled })}>{service.enabled ? '暂停' : '启动'}</Button></Space> },
      { key: 'startup', label: startupLabel, children: <Switch aria-label={`网络服务${startupLabel}`} checked={service.autoStart} loading={serviceBusy} onChange={autoStart => void changeService('network_service_set_autostart', { autoStart })} /> },
    ]} />}
    {!!serviceError && <Failure error={serviceError} />}
    <Failure error={error} />
    {error instanceof ApiError && error.code === 'instance_mismatch' && <Button danger loading={busy} onClick={() => Modal.confirm({ title: '切换服务实例', content: '将清除当前登录和预览内容，连接此地址上的新服务。', okText: '切换并重新登录', cancelText: '取消', onOk: () => save(true) })}>绑定新的服务实例</Button>}
  </Modal>;
}
