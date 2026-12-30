import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { App, Button, Dropdown, Empty, Select, Space, Tag, Tooltip } from 'antd';
import { CopyOutlined, FolderOpenOutlined, HistoryOutlined, MinusOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Bubble, Conversations, Sender } from '@ant-design/x';
import XMarkdown from '@ant-design/x-markdown';
import { Channel } from '@tauri-apps/api/core';
import { errorMessage, native } from '../../lib/api';
import { useAgentPages } from './page-actions';
import { AgentActivities, type Activity, type ReportArtifact, type ReportDrill } from './activity';
import { SaveReportFlow } from './SaveReportFlow';

type Thread = { id: string; title: string };
type Chat = { id?: number; role: 'user' | 'assistant'; text: string; activities?: Activity[] };
type CompletedTurn = { previousId: number | null; userId: number; thread: Thread; reply: Chat };
type Extensions = { skills: string[]; mcp: string[] };
type ToolEvent = { type: 'tool'; id: string; name: string; args: unknown; approve: boolean };
type AgentEvent = { type: 'ready' } | { type: 'delta'; text: string } | { type: 'activity'; activity: Activity } | ToolEvent;
type ActiveRun = { id: string; stopping: boolean; ready: boolean; apply?: (event: ToolEvent) => Promise<void> };
const noExtensions: Extensions = { skills: [], mcp: [] };
const markdownOptions = { FORBID_TAGS: ['img'] };
const LiveActivities = memo(AgentActivities);

const ChatMessage = memo(function ChatMessage({ item, route, onDrill, onSave, onCopy }: {
  item: Chat; route: string; onDrill: (selection: ReportDrill) => void;
  onSave?: (reports: ReportArtifact[]) => void; onCopy: (text: string) => void;
}) {
  const script = route === 'development' && item.role === 'assistant'
    ? item.text?.match(/\x60{3}(?:javascript|js|python|py)\s*\n([\s\S]*?)\x60{3}/i)?.[1]
    : undefined;
  return <div className="rd-agent-turn">
    {!!item.activities?.length && <AgentActivities activities={item.activities} route={route} onDrill={onDrill} onSave={onSave} />}
    {item.text && <Bubble placement={item.role === 'user' ? 'end' : 'start'}
      footer={<>{script && <Button size="small" type="link" onClick={() => onCopy(script)}>复制脚本</Button>}<Tooltip title="复制消息"><Button size="small" type="text" icon={<CopyOutlined />} aria-label="复制消息" onClick={() => onCopy(item.text)} /></Tooltip></>}
      content={item.role === 'assistant' ? <XMarkdown dompurifyConfig={markdownOptions} escapeRawHtml openLinksInNewTab>{item.text}</XMarkdown> : item.text} />}
  </div>;
});

export type AgentPanelProps = { route: string; title: string; enabled: boolean; onOpenWorkflow?: () => void }

export default function AgentPanel({ route, title, enabled, open, onClose, onOpenWorkflow }: AgentPanelProps & { open: boolean; onClose: () => void }) {
  const { notification, message } = App.useApp();
  const pages = useAgentPages();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadId, setThreadId] = useState<string>(() => crypto.randomUUID());
  const [chat, setChat] = useState<Chat[]>([]);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState<ToolEvent[]>([]);
  const [stream, setStream] = useState('');
  const [activities, setActivities] = useState<Activity[]>([]);
  const [savePlan, setSavePlan] = useState<ReportArtifact[]>();
  const [status, setStatus] = useState(false);
  const [loading, setLoading] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [extensions, setExtensions] = useState<Extensions>(noExtensions);
  const [skill, setSkill] = useState<string>();
  const [mcp, setMcp] = useState<string>();
  const run = useRef<ActiveRun | null>(null);
  const lifetime = useRef(0);
  const selection = useRef(0);
  const current = useRef({ route, enabled });
  const transcript = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { current.current = { route, enabled }; }, [route, enabled]);
  useEffect(() => {
    return () => {
      lifetime.current++;
      selection.current++;
      if (run.current) void native('agent_cancel', { runId: run.current.id }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    const box = transcript.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [chat, stream, pending, activities, open]);

  const failed = useCallback((title: string, error: unknown) => {
    notification.error({ title, description: errorMessage(error), placement: 'bottomRight' });
  }, [notification]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      void native<Thread[]>('agent_threads').then(items => {
        if (active) setThreads(items);
      }).catch(error => { if (active) failed('读取聊天失败', error); });
    });
    return () => { active = false; };
  }, [open, failed]);
  const refreshExtensions = async () => {
    try {
      const next = await native<Extensions>('agent_extensions');
      setExtensions(next);
      setSkill(value => value && next.skills.includes(value) ? value : undefined);
      setMcp(value => value && next.mcp.includes(value) ? value : undefined);
    } catch (error) { failed('读取 Agent 扩展失败', error); }
  };
  const select = async (id: string, existing: boolean) => {
    if (run.current) return;
    const version = ++selection.current;
    setHistoryOpen(false);
    setThreadId(id);
    setChat([]);
    setInput('');
    setPending([]);
    setActivities([]);
    setStream('');
    setLoading(existing);
    if (!existing) return;
    try {
      const messages = await native<Chat[]>('agent_messages', { threadId: id });
      if (version === selection.current) setChat(messages);
    } catch (error) { if (version === selection.current) failed('读取聊天失败', error); }
    finally { if (version === selection.current) setLoading(false); }
  };
  const respond = (runId: string, toolId: string, result: Record<string, unknown>) =>
    native('agent_tool_result', { runId, toolId, result });

  const drill = useCallback(async (selection: ReportDrill) => {
    try {
      const result = enabled && await pages?.current.get(route)?.apply?.('drill_analysis_result', selection);
      if (!result || result.ok !== true) throw new Error(result ? String(result.message) : '请打开对应报表');
    } catch (error) { failed('无法查看明细', error); }
  }, [enabled, pages, route, failed]);

  const copyMessage = useCallback(async (text: string) => {
    try { await navigator.clipboard.writeText(text); void message.success('已复制'); }
    catch (error) { failed('复制消息失败', error); }
  }, [message, failed]);

  const approve = async (event: ToolEvent, approved: boolean) => {
    const active = run.current;
    if (!active || active.stopping) return;
    const id = active.id;
    setPending(items => items.filter(item => item.id !== event.id));
    if (event.name === 'save_workflow') {
      if (approved) { await active.apply?.(event); return; }
      try { await respond(id, event.id, { ok: false, message: '用户拒绝保存流程' }); }
      catch (error) { if (run.current === active && !active.stopping) failed('工具操作失败', error); }
      return;
    }
    try { await respond(id, event.id, { approved }); }
    catch (error) { if (run.current?.id === id && !run.current.stopping) failed('工具操作失败', error); }
  };

  const submit = async (value: string) => {
    const text = value.trim();
    if (!text || run.current || loading || !enabled) return;
    const started: ActiveRun = { id: crypto.randomUUID(), stopping: false, ready: false };
    run.current = started;
    const generation = lifetime.current;
    const alive = () => lifetime.current === generation && run.current === started;
    const action = pages?.current.get(route);
    const details = action?.snapshot() ?? {};
    const fingerprint = () => action?.fingerprint?.() ?? JSON.stringify(action?.snapshot() ?? {});
    let snapshot = fingerprint();
    let pageActions = Promise.resolve();
    started.apply = event => {
      pageActions = pageActions.then(async () => {
        if (!alive() || started.stopping) return;
        const samePage = current.current.enabled && current.current.route === route && action && pages?.current.get(route) === action;
        let result: Record<string, unknown> = { ok: false, retryable: false, message: '页面或草稿已变更，请在当前页面重新发送请求' };
        try {
          if (samePage && action.apply && fingerprint() === snapshot) {
            if (event.name === 'draft_workflow') {
              let change: ReturnType<NonNullable<typeof action.apply>> | undefined;
              flushSync(() => { change = action.apply?.(event.name, event.args, started.id); });
              const applied = fingerprint();
              if (change) result = await change;
              if (result.ok === true) snapshot = applied;
            } else {
              result = await action.apply(event.name, event.args, started.id);
            }
          }
        } catch (error) {
          result = { ok: false, message: errorMessage(error), retryable: event.name !== 'draft_workflow' };
        }
        if (alive() && !started.stopping) await respond(started.id, event.id, result);
      }).catch(error => { if (alive() && !started.stopping) failed('工具操作失败', error); });
      return pageActions;
    };
    setInput('');
    setStatus(true);
    setStream('');
    setActivities([]);
    setChat(messages => [...messages, { role: 'user', text }]);
    const progress = new Channel<AgentEvent>();
    progress.onmessage = event => {
      if (!alive()) return;
      if (event.type === 'ready') {
        started.ready = true;
        if (started.stopping) void native('agent_cancel', { runId: started.id }).catch(error => {
          if (alive()) { started.stopping = false; failed('停止回复失败', error); }
        });
        return;
      }
      if (started.stopping) return;
      if (event.type === 'delta') {
        setStream(previous => previous + event.text);
        return;
      }
      if (event.type === 'activity') {
        setActivities(items => items.some(item => item.id === event.activity.id)
          ? items.map(item => item.id === event.activity.id ? event.activity : item)
          : [...items, event.activity]);
        return;
      }
      if (event.approve) {
        setPending(items => [...items, event]);
        return;
      }
      void started.apply?.(event);
    };
    try {
      let completed: CompletedTurn | null = null;
      try {
        completed = await native<CompletedTurn | null>('agent_send', { request: { runId: started.id, threadId, text, page: { route, title, details }, skill, mcp }, progress });
      } catch (error) {
        if (alive() && !started.stopping) {
          failed('AI 回复失败', error);
          setInput(text);
        }
      }
      if (!alive()) return;
      // A stale transcript, interrupted first reply or older client needs a reload.
      if (completed?.thread.id === threadId && completed.previousId === (chat[chat.length - 1]?.id ?? null)) {
        const { userId, thread, reply } = completed;
        setChat([...chat, { id: userId, role: 'user', text }, reply]);
        setThreads(items => [thread, ...items.filter(item => item.id !== threadId)]);
        return;
      }
      const [messages, history] = await Promise.allSettled([
        native<Chat[]>('agent_messages', { threadId }),
        native<Thread[]>('agent_threads'),
      ]);
      if (alive()) {
        if (messages.status === 'fulfilled') setChat(messages.value);
        else failed('读取聊天失败', messages.reason);
        if (history.status === 'fulfilled') setThreads(history.value);
        else failed('读取会话失败', history.reason);
      }
    } finally {
      if (alive()) {
        run.current = null;
        setPending([]);
        setActivities([]);
        setStream('');
        setStatus(false);
      }
    }
  };

  const stop = async () => {
    const active = run.current;
    if (!active || active.stopping) return;
    active.stopping = true;
    setPending([]);
    if (!active.ready) return;
    try { await native('agent_cancel', { runId: active.id }); }
    catch (error) { if (run.current === active) { active.stopping = false; failed('停止回复失败', error); } }
  };

  const embedded = route === 'dacp' || route === 'online-links';
  if (!open) return null;

  const label = threads.find(thread => thread.id === threadId)?.title || '新聊天';
  return <aside className={`rd-agent-panel${embedded ? ' is-embedded' : ''}`} aria-label="AI 助手">
    <header className="rd-agent-header">
      <Dropdown trigger={['click']} open={historyOpen} onOpenChange={setHistoryOpen}
        popupRender={() => <div className="rd-agent-history"><Conversations activeKey={threadId} items={threads.map(thread => ({ key: thread.id, label: thread.title }))}
          onActiveChange={key => void select(key, true)} />{threads.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无聊天" />}</div>}>
        <Button type="text" className="rd-agent-thread" icon={<HistoryOutlined />} title={label} disabled={status}>{label}</Button>
      </Dropdown>
      <Button type="text" icon={<PlusOutlined />} aria-label="新建聊天" title="新建聊天" disabled={status} onClick={() => void select(crypto.randomUUID(), false)} />
      <Button type="text" icon={<MinusOutlined />} aria-label="收起 AI 助手" title="收起 AI 助手" onClick={onClose} />
    </header>
    <div className="rd-agent-transcript" ref={transcript} aria-label="聊天消息" aria-busy={loading || status}>
      {chat.map((item, index) => <ChatMessage key={item.id ?? 'local-' + index} item={item} route={route}
        onDrill={drill} onSave={onOpenWorkflow ? setSavePlan : undefined} onCopy={copyMessage} />)}
      {status && activities.length > 0 && <LiveActivities activities={activities} route={route} onDrill={drill} />}
      {status && (stream ? <Bubble content={<XMarkdown dompurifyConfig={markdownOptions} escapeRawHtml openLinksInNewTab>{stream}</XMarkdown>} /> : !activities.length && <Bubble content="" loading />)}
      {pending.map(event => <div className="rd-agent-tool" key={event.id}>
        <strong>{event.name === 'save_workflow' ? '保存当前流程？' : event.name}</strong>
        {event.name === 'save_workflow' ? <p>保存当前画布、启用状态和定时设置。</p> : <pre>{JSON.stringify(event.args, null, 2)}</pre>}
        <Space><Button onClick={() => void approve(event, false)}>{event.name === 'save_workflow' ? '取消' : '拒绝'}</Button><Button type="primary" onClick={() => void approve(event, true)}>{event.name === 'save_workflow' ? '确认保存' : '运行工具'}</Button></Space>
      </div>)}
    </div>
    <div className="rd-agent-input">
      <div className="rd-agent-context"><Tag>{title || '工作台'}</Tag><Button type="text" size="small" onClick={() => {
        setExtensionsOpen(value => !value);
        if (!extensionsOpen) void refreshExtensions();
      }} disabled={status}>技能与 MCP</Button></div>
      {extensionsOpen && <div className="rd-agent-extensions">
        <Select aria-label="技能" allowClear placeholder="技能" options={extensions.skills.map(value => ({ value }))} value={skill} onChange={setSkill} disabled={status} />
        <Select aria-label="MCP 服务" allowClear placeholder="MCP" options={extensions.mcp.map(value => ({ value }))} value={mcp} onChange={setMcp} disabled={status} />
        <Button icon={<FolderOpenOutlined />} title="打开 Agent 配置目录" aria-label="打开 Agent 配置目录" onClick={() => void native('agent_open_extensions').catch(error => failed('打开配置目录失败', error))} />
        <Button icon={<ReloadOutlined />} title="刷新技能和 MCP" aria-label="刷新技能和 MCP" onClick={() => void refreshExtensions()} />
      </div>}
      <Sender value={input} onChange={setInput} onSubmit={value => void submit(value)} onCancel={() => void stop()}
        placeholder="给 AI 助手发消息" disabled={!enabled || loading} loading={status} />
    </div>
    {savePlan && onOpenWorkflow && <SaveReportFlow reports={savePlan} onClose={() => setSavePlan(undefined)} onOpenWorkflow={() => { onClose(); onOpenWorkflow(); }} />}
  </aside>;
}
