import { useEffect, useRef, useState } from 'react';
import { CloseOutlined, CodeOutlined, DeleteOutlined, PlusOutlined, RobotOutlined, SlidersOutlined } from '@ant-design/icons';
import { App, Button, Form, Input, Modal, Popconfirm, Select } from 'antd';
import { errorMessage, native } from '../../lib/api';
import { collector } from '../../lib/collector';
import './system-settings.css';

type AiItem = { provider: string; baseUrl: string; model: string; protocol: 'chat-completions' | 'responses' };
type AiForm = AiItem & { apiKey?: string };
type EnvironmentDraft = { name: string; value?: string };
const DACP_SESSION = 'DACP_JSESSIONID';
const defaultAi: AiItem = { provider: 'openai-compatible', baseUrl: '', model: '', protocol: 'chat-completions' };

function saveOnEnter(event: React.KeyboardEvent<HTMLInputElement>) {
  event.preventDefault();
  event.currentTarget.blur();
}

function SecretSetting({ name, configured, onSave, onRemove, disabled }: {
  name: string;
  configured: boolean;
  disabled?: boolean;
  onSave: (value: string) => Promise<boolean>;
  onRemove?: () => Promise<boolean>;
}) {
  const [value, setValue] = useState<string>();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (value === undefined || saving) return;
    setSaving(true);
    if (await onSave(value)) setValue(current => current === value ? undefined : current);
    setSaving(false);
  };
  return <div className="rd-settings-variable">
    <label><span>{name}</span><Input.Password aria-label={name} autoComplete="off" disabled={disabled || saving}
      placeholder={configured ? '已配置，输入新值可替换' : undefined} value={value ?? ''}
      onChange={event => setValue(event.target.value)} onBlur={() => void save()} onPressEnter={saveOnEnter} /></label>
    {onRemove && <Popconfirm title={`删除变量 ${name}？`} description="后续运行的流程将无法读取该变量。"
      okText="删除" cancelText="取消" onConfirm={async () => { await onRemove(); }}>
      <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除 ${name}`} />
    </Popconfirm>}
  </div>;
}

export default function SystemSettingsDialog({ title, onClose }: { title: string; onClose: () => void }) {
  const { notification } = App.useApp();
  const [form] = Form.useForm<AiForm>();
  const [aiReady, setAiReady] = useState(false);
  const [savedCookie, setSavedCookie] = useState<boolean>();
  const [pythonPath, setPythonPath] = useState<string>();
  const [runtimes, setRuntimes] = useState<{ path: string; version?: string }[]>([]);
  const [names, setNames] = useState<string[]>();
  const [draft, setDraft] = useState<EnvironmentDraft>();
  const [adding, setAdding] = useState(false);
  const savedAi = useRef(defaultAi);
  const savedPython = useRef('');
  const pending = useRef(Promise.resolve());

  useEffect(() => {
    let active = true;
    const load = async <T,>(title: string, request: Promise<T>, apply: (value: T) => void) => {
      try { const value = await request; if (active) apply(value); }
      catch (cause) { if (active) notification.error({ title, description: errorMessage(cause) }); }
    };
    void load('读取 DACP 凭证状态失败', native<{ saved: boolean }>('dacp_status'), value => setSavedCookie(value.saved));
    void load('读取环境变量失败', native<string[]>('app_environment_list'), setNames);
    void load('读取 AI 接口配置失败', native<{ items: Partial<AiItem>[] }>('ai_settings_get'), value => {
      savedAi.current = { ...defaultAi, ...value.items[0] };
      form.setFieldsValue(savedAi.current);
      setAiReady(true);
    });
    void load('读取默认 Python 环境失败', collector.pythonSettings(), value => {
      savedPython.current = value.defaultPath || '';
      setPythonPath(savedPython.current);
    });
    void load('读取 Python 环境列表失败', collector.runtimes(), value => setRuntimes(value.items || []));
    return () => { active = false; };
  }, [form, notification]);

  const save = (title: string, operation: () => Promise<void>) => {
    const result = pending.current.then(operation);
    pending.current = result.catch(cause => { notification.error({ title, description: errorMessage(cause) }); });
    return result.then(() => true, () => false);
  };
  const savePython = (value: string) => {
    const path = value.trim();
    void save('保存 Python 环境失败', async () => {
      if (path === savedPython.current) return;
      await collector.savePythonSettings(path);
      savedPython.current = path;
    });
  };
  const saveAi = () => {
    const { provider, baseUrl, model, protocol = 'chat-completions', apiKey = '' } = form.getFieldsValue(true);
    const values = { provider, baseUrl: baseUrl?.trim() || '', model: model?.trim() || '', protocol };
    void save('保存 AI 接口失败', async () => {
      const previous = savedAi.current;
      if (!apiKey && previous.provider === values.provider && previous.baseUrl === values.baseUrl && previous.model === values.model && previous.protocol === values.protocol) return;
      await native('ai_settings_save', { input: { ...values, apiKey } });
      savedAi.current = values;
      if (apiKey && form.getFieldValue('apiKey') === apiKey) form.setFieldValue('apiKey', '');
    });
  };
  const saveCookie = (value: string) => {
    const input = value.trim();
    const credential = input.match(/(?:^|;\s*)JSESSIONID=([^;]+)/i)?.[1].trim() ?? input;
    return save('保存 DACP 凭证失败', async () => {
      if (!credential) return;
      await native('dacp_credential_save', { request: { credential } });
      window.dispatchEvent(new Event('rightdata:dacp-credential'));
      setSavedCookie(true);
    });
  };
  const saveVariable = (name: string, value: string | null) => save('保存环境变量失败', async () => {
    setNames(await native<string[]>('app_environment_update', { input: { name, value } }));
  });
  const addVariable = async () => {
    const name = draft?.name.trim();
    if (!name || draft?.value === undefined || adding) return;
    if (names?.some(item => item.toUpperCase() === name.toUpperCase())) {
      notification.error({ title: '变量已存在', description: '请直接修改现有变量。' });
      return;
    }
    setAdding(true);
    if (await saveVariable(name, draft.value)) setDraft(undefined);
    setAdding(false);
  };

  const close = () => {
    // Escape can close the dialog before a focused field receives blur.
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    onClose();
  };

  return <Modal open centered title={title} width={720} footer={null} onCancel={close} className="rd-system-settings">
    <section aria-label="Python 环境">
      <h3><CodeOutlined />Python 环境</h3>
      <div className="rd-settings-fields">
        <label>默认环境<Select aria-label="默认环境" showSearch={{ optionFilterProp: 'label' }} allowClear value={pythonPath || undefined}
          disabled={pythonPath === undefined} placeholder="选择默认 Python 环境"
          labelRender={({ value }) => runtimes.find(item => item.path === value)?.version || '自定义路径'}
          options={runtimes.map(item => ({ value: item.path, label: item.version ? `${item.version} · ${item.path}` : item.path }))}
          onChange={value => { setPythonPath(value || ''); savePython(value || ''); }} /></label>
        <label>环境路径<Input aria-label="环境路径" value={pythonPath ?? ''} disabled={pythonPath === undefined}
          placeholder="Python 可执行文件的绝对路径" onChange={event => setPythonPath(event.target.value)}
          onBlur={event => savePython(event.target.value)} onPressEnter={saveOnEnter} /></label>
      </div>
    </section>
    <section aria-label="AI 接口">
      <h3><RobotOutlined />AI 接口</h3>
      <Form form={form} className="rd-settings-fields" layout="vertical" initialValues={defaultAi} disabled={!aiReady}>
        <Form.Item name="provider" label="提供方"><Select onChange={saveAi}
          options={[{ value: 'deepseek', label: 'DeepSeek' }, { value: 'openai-compatible', label: 'OpenAI 风格接口' }]} /></Form.Item>
        <Form.Item name="protocol" label="API 协议"><Select onChange={saveAi} options={[
          { value: 'chat-completions', label: 'OpenAI Chat Completions' },
          { value: 'responses', label: 'OpenAI Responses' },
        ]} /></Form.Item>
        <Form.Item className="rd-settings-address" name="baseUrl" label="API 地址"><Input placeholder="https://api.example.com/v1"
          onBlur={saveAi} onPressEnter={saveOnEnter} /></Form.Item>
        <Form.Item name="model" label="模型"><Input placeholder="例如 deepseek-chat" onBlur={saveAi} onPressEnter={saveOnEnter} /></Form.Item>
        <Form.Item name="apiKey" label="API Key"><Input.Password placeholder="留空保持现有 Key" autoComplete="off"
          onBlur={saveAi} onPressEnter={saveOnEnter} /></Form.Item>
      </Form>
    </section>
    <section aria-label="环境变量">
      <div className="rd-settings-heading">
        <h3><SlidersOutlined />环境变量</h3>
        <Button size="small" icon={<PlusOutlined />} disabled={!names || !!draft}
          onClick={() => setDraft({ name: '' })}>添加变量</Button>
      </div>
      <SecretSetting name={DACP_SESSION} configured={savedCookie ?? false} disabled={savedCookie === undefined} onSave={saveCookie} />
      {draft && <div className="rd-settings-variable-draft" onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) void addVariable();
      }}>
        <Input autoFocus aria-label="变量名" placeholder="变量名" value={draft.name} disabled={adding}
          onChange={event => setDraft({ ...draft, name: event.target.value })} onPressEnter={saveOnEnter} />
        <div className="rd-settings-variable">
          <Input.Password aria-label="变量值" placeholder="变量值" autoComplete="off" value={draft.value ?? ''}
            disabled={adding} onChange={event => setDraft({ ...draft, value: event.target.value })} onPressEnter={saveOnEnter} />
          <Button type="text" icon={<CloseOutlined />} aria-label="取消添加变量" disabled={adding} onClick={() => setDraft(undefined)} />
        </div>
      </div>}
      {names?.map(name => <SecretSetting key={name} name={name} configured
        onSave={value => saveVariable(name, value)} onRemove={() => saveVariable(name, null)} />)}
    </section>
  </Modal>;
}
