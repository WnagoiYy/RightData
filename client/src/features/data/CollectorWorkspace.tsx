import { TaskLocation } from './TaskLocation';
import { StringPicker } from '../../components/StringPicker';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { App, AutoComplete, Button, Drawer, Dropdown, Input, InputNumber, Modal, Select, Space, Spin, Switch, Table, Tag, Tooltip } from 'antd';
import {
  FullscreenOutlined,
  FolderOpenOutlined,
  SwapOutlined,
  ArrowLeftOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  CloudServerOutlined,
  CloudDownloadOutlined,
  CloudUploadOutlined,
  CodeOutlined,
  CommentOutlined,
  CopyOutlined,
  DatabaseOutlined,
  EditOutlined,
  EllipsisOutlined,
  FileExcelOutlined,
  FileTextOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { addEdge, useEdgesState, useNodesState, type Connection } from '@xyflow/react';

import { onDemand } from '../../components/onDemand';
import { useIdlePreload } from '../../lib/use-idle-preload';
import { useEventCallback } from '../../lib/use-event-callback';
import WorkflowCanvas, { WorkflowDeleteButton, type WorkflowNode, type WorkflowNodeDefinition } from '../../components/workflow/WorkflowCanvas';
import { collector, type AgentWorkflowTest, type CollectorEdge, type CollectorFlow, type CollectorJob, type CollectorNode, type CollectorNodeKind, type TestStep } from '../../lib/collector';
import { hasWorkflowCycle, organizeWorkflow, upstreamNodeIds } from '../../lib/workflow';
import WorkflowStepOutput from './WorkflowStepOutput';
import DateVariableButton from '../../components/workflow/DateVariableButton';
import CronEditor, { validCron } from '../../components/workflow/CronEditor';
import { errorMessage, type Api } from '../../lib/api';
import { usePageVisible } from '../../lib/page-visibility';
import { useAgentPage } from '../agent/page-actions';
import { objectOf, workflowDraft, workflowTest, WorkflowTargets } from '../agent/workflow-draft';
import { insertOnEdge, isRowSink, isStarterFlow, outputKinds, pythonDownload, pythonRows, sourceKinds, suggestedSlot } from './workflow-edit';
import { markets } from '../../../extensions/dacp-workbench/src/markets';
import { DEFAULT_QUERY_LIMIT } from '../../../extensions/dacp-workbench/src/query-limit';
import './collector-workspace.css';

const Editor = onDemand(async () => (await import('../../lib/monaco')).default, <div className="page-loading"><Spin /></div>);
const WorkflowLogs = onDemand(async () => (await import('./WorkflowLogs')).default, <Spin />);

const nodeDefinitions: WorkflowNodeDefinition[] = [
  { type: 'start', label: '开始', category: '流程控制', description: '流程唯一入口，不可删除', accent: '#2f6df6', icon: <PlayCircleOutlined /> },
  { type: 'end', label: '结束', category: '流程控制', description: '流程唯一出口，不可删除', accent: '#1a9a76', icon: <CheckCircleOutlined /> },
  { type: 'source', label: '集市数据源', category: '数据源', description: '执行 DACP SQL 查询', accent: '#3c78d8', icon: <DatabaseOutlined /> },
  { type: 'write', label: '写入数据库', category: '输出', description: '把处理后的数据写入已登记的数据集', accent: '#1a9a76', icon: <CloudServerOutlined /> },
  { type: 'sql', label: '本机 SQL', category: '数据处理', description: '查询本机数据库', accent: '#3c78d8', icon: <DatabaseOutlined /> },
  { type: 'excel-write', label: '写入 Excel', category: '输出', description: '将上游数据保存为本地工作表', accent: '#238668', icon: <FileExcelOutlined /> },
  { type: 'excel', label: '填充 Excel 模板', category: '输出', description: '将变量写入指定单元格', accent: '#1a9a76', icon: <CloudServerOutlined /> },
  { type: 'system-source', label: '系统数据源', category: '数据源', description: '读取业务数据库中的表', accent: '#3973b8', icon: <DatabaseOutlined /> },
  { type: 'report-analysis', label: '报表分析', category: '数据处理', description: '重跑已保存的报表统计', accent: '#3973b8', icon: <DatabaseOutlined />, palette: false },
  { type: 'spreadsheet-source', label: '表格数据源', category: '数据源', description: '读取 XLSX 或 XLS 工作表', accent: '#238668', icon: <FileExcelOutlined /> },
  { type: 'text-source', label: '文本数据源', category: '数据源', description: '按分隔符读取 CSV、TSV 或 TXT', accent: '#6578b3', icon: <FileTextOutlined /> },
  { type: 'json-source', label: 'JSON 数据源', category: '数据源', description: '读取 JSON 对象或数组', accent: '#97613c', icon: <CodeOutlined /> },
  { type: 'condition', label: '条件判断', category: '逻辑', description: '判断上游结果或筛选数据行', accent: '#18a0b8', icon: <BranchesOutlined /> },
  { type: 'merge-rows', label: '合并数据', category: '数据处理', description: '合并多个上游的同字段数据行', accent: '#3c78d8', icon: <BranchesOutlined /> },
  { type: 'python', label: 'Python 脚本', category: '脚本', description: '传入节点变量并执行 Python 代码', accent: '#527dd5', icon: <CodeOutlined /> },
  { type: 'comment', label: '注释', category: '流程控制', description: '在画布上记录流程说明', accent: '#e0a23d', icon: <CommentOutlined /> },
];

const dacpFields = {dsName:'数据源名称',dsSchema:'模式',env:'环境',runEnv:'运行环境',teamName:'团队名',queueName:'队列名'};
const defaultDacpLimit = DEFAULT_QUERY_LIMIT;
const dacpSourceOptions = markets.map(({value, label}) => ({value, label, title: value}));
const dacpRunEnvOptions = ['METADB', 'METADBS'].map(value => ({ value, label: value }));
function dacpBinding(value: unknown) {
  const config = objectOf(value) ?? {};
  return Object.fromEntries([...Object.keys(dacpFields), 'limit'].flatMap(key => {
    const setting = key === 'limit' && typeof config.limit === 'number' ? String(config.limit) : config[key];
    return typeof setting === 'string' && setting.trim() ? [[key, setting.trim().slice(0, 120)]] : [];
  }));
}
type ReadConnection = {id:string;name:string;datasetId:string};
type DatasetOption = { id: string; name: string };
type FlowMeta = {
  dacp: Record<string,string>;
  name: string;
  source: string;
  table: string;
  enabled: boolean;
  writeMode: CollectorFlow['writeMode'];
  uploadPolicy: CollectorFlow['uploadPolicy'];
  scheduleEnabled: boolean;
  scheduleInterval?: number;
  scheduleDailyAt?: string;
  scheduleExpression?: string;
  scheduleMode?: string;
  startAt?: string;
  endAt?: string;
  intervalMinutes?: number;
  dateOffsetDays?: number;
};

const definitionOf = (type?: string) => nodeDefinitions.find(item => item.type === type);
const sourceOptions = sourceKinds.map(kind => definitionOf(kind)!);
const outputOptions = outputKinds.map(kind => definitionOf(kind)!);
const processingOptions = ['python', 'condition'].map(kind => definitionOf(kind)!);
const endOptions = [...processingOptions, ...outputOptions];
const noInsertOptions: WorkflowNodeDefinition[] = [];
const agentKinds = new Set(nodeDefinitions.map(item => item.type));
const labelOf = (type?: string) => definitionOf(type)?.label || type || '节点';
const emptyFlow = (): CollectorFlow => ({ flowVersion: 1, nodes: [], edges: [], writeMode: 'append', uploadPolicy: 'manual' });

function safeFlow(value: unknown): CollectorFlow {
  const flow = value as Partial<CollectorFlow> || {};
  return {
    ...emptyFlow(),
    ...flow,
    flowVersion: 1,
    nodes: Array.isArray(flow.nodes) ? flow.nodes.filter(Boolean).map(node => ({ ...node, type: 'workflow', data: { ...node.data, label: node.data?.kind === 'source' && node.data?.label === '数据源' ? '集市数据源' : node.data?.label } })) : [],
    edges: Array.isArray(flow.edges) ? flow.edges.map(({ sourceHandle: _source, targetHandle: _target, ...edge }) => edge) : [],
  };
}

function configOf(node: CollectorNode) {
  return (node.data.config || {}) as Record<string, unknown>;
}

function valueOf(node: CollectorNode, key: string) {
  const value = configOf(node)[key];
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function writeDatasetId(node: CollectorNode, datasets: DatasetOption[], connections: ReadConnection[]) {
  const id = valueOf(node, 'datasetId');
  if (id) return id;
  const name = valueOf(node, 'datasetName');
  if (valueOf(node, 'mode') === 'period-replace') {
    const registered = connections.filter(item => item.name === name);
    if (registered.length) return registered.length === 1 ? registered[0].datasetId : '';
  }
  const matches = datasets.filter(item => item.name === name);
  return matches.length === 1 ? matches[0].id : '';
}

function summaryFor(kind: CollectorNodeKind, config: Record<string, unknown>) {
  const text = (key: string, fallback: string) => typeof config[key] === 'string' && config[key] ? String(config[key]) : fallback;
  switch (kind) {
    case 'start': return '流程入口';
    case 'end': return '流程出口';
    case 'source': return 'DACP SQL';
    case 'system-source': return config.mode === 'sql' ? 'SQL 查询' : text('table', '未选择数据表');
    case 'report-analysis': return text('reportName', '报表分析');
    case 'spreadsheet-source': case 'text-source': case 'json-source': return text('path', '未选择文件');
    case 'python': return Array.isArray(config.inputs) && config.inputs.some(input => input.name === 'url') ? '网络下载' : '系统默认 Python 环境';
    case 'excel-write': case 'excel': return text('outputPath', '未选择输出文件');
    case 'comment': return text('text', '');
    case 'condition': return `${text('field', '字段')} ${text('op', 'exists')} ${text('value', '')}`.trim();
    case 'write': return `${text('table', '目标表未选择')} · ${({ append:'追加', replace:'替换整表', 'period-replace':'仅覆盖本次账期', upsert:'更新写入' } as Record<string, string>)[text('mode', 'append')] ?? text('mode','')}`;
    default: return definitionOf(kind)?.description || '未配置';
  }
}

const emptyScript = 'def main(**kwargs):\n    return {"result": kwargs}\n';

function makeNode(kind: CollectorNodeKind, position: { x: number; y: number }): CollectorNode {
  return {
    id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: 'workflow',
    position,
    data: { kind, label: labelOf(kind), summary: summaryFor(kind, {}), config: kind === 'condition' ? {mode:'gate',op:'eq'} : kind === 'python' ? { script: emptyScript, outputs: [{ name: 'result', type: 'Object' }] } : {} },
  } as CollectorNode;
}

function ensureFlowBoundaries(flow: CollectorFlow): CollectorFlow {
  if (!flow.nodes.length) {
    const starter = initialFlow();
    return { ...flow, nodes: starter.nodes, edges: starter.edges };
  }

  const nodes = [...flow.nodes];
  const edges = [...flow.edges];
  let start = nodes.find(node => node.data.kind === 'start');
  let end = nodes.find(node => node.data.kind === 'end');
  if (start && end) return flow;
  const executable = () => nodes.filter(node => node.data.kind !== 'comment' && node.data.kind !== 'start' && node.data.kind !== 'end');

  if (!start) {
    const first = executable()[0];
    start = makeNode('start', { x: (first?.position.x || 90) - 280, y: first?.position.y || 190 });
    nodes.unshift(start);
  }
  if (!end) {
    const last = executable()[executable().length - 1];
    end = makeNode('end', { x: (last?.position.x || 680) + 280, y: last?.position.y || 190 });
    nodes.push(end);
  }

  const nodeIds = new Set(nodes.map(node => node.id));
  const incoming = new Set(edges.map(edge => edge.target));
  const outgoing = new Set(edges.map(edge => edge.source));
  const addBoundaryEdges = (source: CollectorNode, targetIds: string[]) => {
    targetIds.forEach(target => {
      if (source.id === target || edges.some(edge => edge.source === source.id && edge.target === target)) return;
      edges.push({ id: `edge-${source.id}-${target}`, source: source.id, target });
    });
  };

  const roots = executable().filter(node => nodeIds.has(node.id) && !incoming.has(node.id)).map(node => node.id);
  const sinks = executable().filter(node => nodeIds.has(node.id) && !outgoing.has(node.id)).map(node => node.id);
  addBoundaryEdges(start, roots.length ? roots : [end.id]);
  sinks.forEach(sink => {
    const node = nodes.find(item => item.id === sink);
    if (node) addBoundaryEdges(node, [end.id]);
  });

  return { ...flow, nodes, edges };
}

function nodeIsProtected(node: Pick<CollectorNode, 'data'>) {
  return node.data.kind === 'start' || node.data.kind === 'end';
}

const nodeIsDeletable = (node: WorkflowNode) => !nodeIsProtected(node);

function flowPathCheck(nodes: CollectorNode[], edges: CollectorEdge[], requireAll = false) {
  const executableNodes = nodes.filter(node => node.data.kind !== 'comment');
  const start = executableNodes.find(node => node.data.kind === 'start');
  const end = executableNodes.find(node => node.data.kind === 'end');
  if (!start || !end) return '流程必须包含开始和结束节点';
  if (executableNodes.filter(node => node.data.kind === 'start').length !== 1 || executableNodes.filter(node => node.data.kind === 'end').length !== 1) return '流程只能有一个开始节点和一个结束节点';
  const next = new Map(executableNodes.map(node => [node.id, [] as string[]]));
  const prev = new Map(executableNodes.map(node => [node.id, [] as string[]]));
  edges.forEach(edge => { next.get(edge.source)?.push(edge.target); prev.get(edge.target)?.push(edge.source); });
  if (prev.get(start.id)?.length || next.get(end.id)?.length) return '开始节点不能有输入，结束节点不能有输出';
  const fromStart = new Set<string>(); const toEnd = new Set<string>();
  const visit = (root: string, graph: Map<string, string[]>, seen: Set<string>) => {
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (seen.has(id)) continue;
      seen.add(id);
      (graph.get(id) || []).forEach(item => queue.push(item));
    }
  };
  visit(start.id, next, fromStart);
  visit(end.id, prev, toEnd);
  if (!fromStart.has(end.id)) return '流程必须从开始节点连接到结束节点';
  if (requireAll) {
    const disconnected = executableNodes.filter(node => !fromStart.has(node.id) || !toEnd.has(node.id));
    if (disconnected.length) return `请补齐连线，以下节点未接入开始到结束的路径：${disconnected.map(node => `${node.data.label ?? node.id}（${node.id}）`).join('、')}`;
    const invalidWrite = executableNodes.find(node => isRowSink(node.data.kind) && prev.get(node.id)?.length !== 1);
    if (invalidWrite) return `写入节点 ${invalidWrite.data.label ?? invalidWrite.id} 必须连接一个直接上游`;
  }
  return '';
}

function initialFlow() {
  const start = makeNode('start', { x: 40, y: 190 });
  const source = makeNode('source', { x: 330, y: 190 });
  const write = makeNode('write', { x: 620, y: 190 });
  const end = makeNode('end', { x: 910, y: 190 });
  return { nodes: [start, source, write, end], edges: [
    { id: `edge-${start.id}-${source.id}`, source: start.id, target: source.id },
    { id: `edge-${source.id}-${write.id}`, source: source.id, target: write.id },
    { id: `edge-${write.id}-${end.id}`, source: write.id, target: end.id },
  ] as CollectorEdge[] };
}

const initialMeta: FlowMeta = {
  dacp: {dsSchema:'gz999',teamName:'GROUP_MKT_999',env:'prod',runEnv:'METADBS',limit:String(defaultDacpLimit)},
  name: '',
  source: '',
  table: '',
  enabled: false,
  writeMode: 'append',
  uploadPolicy: 'manual',
  scheduleEnabled: false,
  scheduleMode: 'daily-until-success',
  startAt: '09:00',
  endAt: '23:00',
  intervalMinutes: 60,
  dateOffsetDays: -1,
};

export default function CollectorWorkspace({ permissions, api }: { permissions: string[]; api: Api }) {
  const { notification, message, modal } = App.useApp();
  const active = usePageVisible();
  const loadVersion = useRef(0);
  const [jobs, setJobs] = useState<CollectorJob[]>([]);
  const [scope, setScope] = useState<'local'|'cloud'>('local');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);
  const [testDate, setTestDate] = useState('');
  const [runningId, setRunningId] = useState('');
  const [logJobId, setLogJobId] = useState<string>();
  const [logsOpen, setLogsOpen] = useState(false);
  const [selected, setSelected] = useState<CollectorJob>();
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const draftVersion = useRef(0);
  const [saving, setSaving] = useState(false);
  const [meta, setMeta] = useState<FlowMeta>(initialMeta);
  const [nodes, setNodes, onNodesChange] = useNodesState<CollectorNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<CollectorEdge>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [panelRequest, setPanelRequest] = useState(0);
  const [testedDate,setTestedDate] = useState('');
  const [steps, setSteps] = useState<Record<string,TestStep>>({});
  const [testing,setTesting] = useState(false);
  const testingRef = useRef(false);
  const savingRef = useRef(false);
  const testGeneration = useRef(0);
  const [connections,setConnections] = useState<ReadConnection[]>([]);
  const checkedTargets = useRef<WorkflowTargets | undefined>(undefined);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]);
  const [tables, setTables] = useState<Record<string, string[]>>({});
  const pendingTables = useRef(new Set<string>());
  const [defaultPythonPath, setDefaultPythonPath] = useState('');
  const canWrite = permissions.includes('*') || permissions.includes('data.write');

  const loadingJobs = useRef(false);
  const load = async (background = false) => {
    if (background && loadingJobs.current) return;
    loadingJobs.current = true;
    const version = ++loadVersion.current;
    try {
      const result = await collector.jobs(scope);
      if (version === loadVersion.current) setJobs(result.items || []);
    } catch (error) {
      if (!background && version === loadVersion.current) message.error(String(error));
    } finally {
      if (version === loadVersion.current) loadingJobs.current = false;
    }
  };

  useEffect(() => {
    if (!active) return;
    let current = true;
    queueMicrotask(() => { if (current) void load(); });
    return () => { current = false; };
  }, [scope, active]);
  const hasScheduledFlows = jobs.some(job => job.enabled && job.flow?.schedule?.enabled);
  useEffect(() => {
    if (!active || editing || scope !== 'local' || !hasScheduledFlows) return;
    const timer = window.setInterval(() => void load(true), 15_000);
    return () => window.clearInterval(timer);
  }, [active, editing, scope, hasScheduledFlows]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    queueMicrotask(async () => {
      if (!current) return;
      try {
        const value = await collector.pythonSettings();
        if (current) setDefaultPythonPath(value.defaultPath || '');
      } catch (error) {
        if (current) notification.error({ title: '读取默认 Python 环境失败', description: String(error) });
      }
    });
    return () => { current = false; };
  }, [active]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const result = await api.request<{ items: ReadConnection[] }>('/api/v1/data-connections', { signal });
        if (!signal.aborted) setConnections(result.items || []);
      } catch (error) {
        if (!signal.aborted) message.error(String(error));
      }
    });
    return () => controller.abort();
  }, [api]);

  const hasScript = editing && nodes.some(node => {
    const kind = node.data.kind;
    return kind === 'sql' || kind === 'source' || kind === 'python' || (kind === 'system-source' && valueOf(node, 'mode') === 'sql');
  });
  useIdlePreload(hasScript ? Editor.preload : undefined);
  const hasWriteNode = editing && nodes.some(node => node.data.kind === 'write');
  useEffect(() => {
    if (!hasWriteNode) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.request<{ datasets: DatasetOption[] }>('/api/v1/datasets', { signal })
      .then(result => { if (!signal.aborted) setDatasets(result.datasets || []); })
      .catch(error => { if (!signal.aborted) message.error(String(error)); });
    return () => controller.abort();
  }, [api, hasWriteNode]);

  const loadTables = useCallback(async (datasetId: string) => {
    if (!datasetId || tables[datasetId] || pendingTables.current.has(datasetId)) return;
    pendingTables.current.add(datasetId);
    try {
      const result = await api.request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(datasetId)}/tables`);
      setTables(current => ({ ...current, [datasetId]: result.tables || [] }));
    } catch (error) {
      message.error(String(error));
    } finally {
      pendingTables.current.delete(datasetId);
    }
  }, [api, tables]);

  const currentNode = editing ? nodes.find(node => node.id === selectedNodeId) : undefined;
  const selectedDatasetId = currentNode?.data.kind === 'write'
    ? writeDatasetId(currentNode, datasets, connections)
    : currentNode?.data.kind === 'system-source' && valueOf(currentNode, 'mode') !== 'sql'
      ? connections.find(item => item.id === valueOf(currentNode, 'connectionId'))?.datasetId || ''
      : '';
  useEffect(() => {
    if (active && selectedDatasetId) void loadTables(selectedDatasetId);
  }, [active, selectedNodeId, selectedDatasetId, loadTables]);

  const canvasNodes = useMemo(() => (nodes as WorkflowNode[]).map(node => {
    const step = steps[node.id];
    if (!step) return node;
    const label = step.state === 'running' ? '运行中' : step.state === 'waiting' ? '待数据' :
      step.state === 'failed' ? '失败' : step.state === 'skipped' ? '已跳过' :
        !nodeIsProtected(node) && step.detail?.rowCount != null ? step.detail.rowCount.toLocaleString('zh-CN') + ' 行' : '成功';
    return { ...node, className: 'workflow-test-' + step.state, data: { ...node.data, statusLabel: label } };
  }), [nodes, steps]);

  const flow = useMemo<CollectorFlow>(() => ({ ...emptyFlow(), ...(selected?.flow || {}), nodes, edges, dacp: { runEnv: initialMeta.dacp.runEnv, env: initialMeta.dacp.env, ...dacpBinding(meta.dacp) }, schedule: meta.scheduleMode === 'daily-until-success'
    ? { enabled: meta.scheduleEnabled, mode: 'daily-until-success', startAt: meta.startAt, endAt: meta.endAt, intervalMinutes: meta.intervalMinutes, dateOffsetDays: meta.dateOffsetDays, timezone: 'Asia/Shanghai' }
    : { enabled: meta.scheduleEnabled, expression: meta.scheduleExpression, dateOffsetDays: meta.dateOffsetDays, timezone: 'Asia/Shanghai' } }), [nodes, edges, selected, meta]);

  const open = (job?: CollectorJob) => {
    draftVersion.current++;
    const draft = safeFlow(job?.flow);
    const removed = draft.nodes.filter(node => !definitionOf(String(node.data.kind)));
    if (removed.length) {
      const ids = new Set(removed.map(node=>node.id));
      draft.nodes = draft.nodes.filter(node=>!ids.has(node.id));
      draft.edges = draft.edges.filter(edge=>!ids.has(edge.source) && !ids.has(edge.target));
      notification.warning({title:'已从草稿移除停用节点',description:removed.map(node=>node.data.label || node.data.kind).join('、') + '。请重新连线后保存。'});
    }
    for (const node of draft.nodes) {
      const config = {...configOf(node)};
      if (node.data.kind === 'source') {
        for (const key of Object.keys(config)) if (key !== 'sql') delete config[key];
      }
      if (node.data.kind === 'python') delete config.runtimeId;
      if (isRowSink(node.data.kind)) delete config.rows;
      node.data = {...node.data,config,summary:summaryFor(node.data.kind as CollectorNodeKind,config)};
    }
    const next = ensureFlowBoundaries(draft);
    setSelected(job);
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelectedNodeId(next.nodes[0]?.id);
    testGeneration.current++;
    setSteps({}); setTestedDate(''); setTesting(false);
    setMeta({
      ...initialMeta,
      dacp: { ...initialMeta.dacp, ...dacpBinding(next.dacp) },
      name: job?.name || '未命名流程',
      source: job?.source || '',
      table: job?.table || '',
      enabled: job?.enabled ?? false,
      writeMode: next.writeMode,
      uploadPolicy: next.uploadPolicy,
      scheduleEnabled: next.schedule?.enabled ?? false,
      scheduleInterval: next.schedule?.intervalSeconds ? Math.round(next.schedule.intervalSeconds / 60) : undefined,
      scheduleDailyAt: next.schedule?.dailyAt,
      scheduleExpression: next.schedule?.expression,
      scheduleMode: next.schedule?.mode || (next.schedule?.expression ? 'cron' : 'daily-until-success'),
      startAt: next.schedule?.startAt || '09:00',
      endAt: next.schedule?.endAt || '23:00',
      intervalMinutes: next.schedule?.intervalMinutes || 60,
      dateOffsetDays: next.schedule?.dateOffsetDays ?? -1,
    });
    setEditing(true);
  };

  const closeEditor = () => {
    draftVersion.current++;
    testGeneration.current++;
    setEditing(false);
    setSelectedNodeId(undefined);
  };

  const resetResults = () => {
    testGeneration.current++;
    setSteps({});
    setTestedDate('');
    setTesting(false);
  };

  const replaceNode = (original: CollectorNode, kind: CollectorNodeKind) => {
    if (kind === original.data.kind || nodeIsProtected(original)) return;
    const replacement = makeNode(kind, original.position);
    const apply = () => {
      resetResults();
      setNodes(current => current.map(node => node.id === original.id
        ? { ...node, data: replacement.data } : node));
      setSelectedNodeId(original.id);
      setPanelRequest(value => value + 1);
    };
    if (Object.keys(configOf(original)).length) {
      modal.confirm({
        title: '切换到' + labelOf(kind) + '？',
        content: '将清除当前节点的配置，保留连线。引用此节点的变量需要重新核对。',
        okText: '切换', cancelText: '取消', centered: true, onOk: apply,
      });
    } else apply();
  };

  const addNode = (type: string) => {
    const kind = type as CollectorNodeKind;
    if (kind === 'start' || kind === 'end') return void message.warning('开始和结束节点只能各有一个');
    const slot = !selected && suggestedSlot(nodes, edges, kind);
    if (slot) return replaceNode(slot, kind);
    const index = nodes.length;
    const node = makeNode(kind, { x: 86 + (index % 3) * 300, y: 145 + Math.floor(index / 3) * 145 });
    setNodes(current => [...current, node]);
    setSelectedNodeId(node.id);
    setPanelRequest(value => value + 1);
  };

  // A drag or label edit must not invalidate the insertion menu on every edge.
  const previousKinds = useRef(new Map<string, CollectorNodeKind>());
  const kinds = useMemo(() => {
    const previous = previousKinds.current;
    if (previous.size === nodes.length && nodes.every(node => previous.get(node.id) === node.data.kind)) return previous;
    return new Map(nodes.map(node => [node.id, node.data.kind as CollectorNodeKind]));
  }, [nodes]);
  useLayoutEffect(() => { previousKinds.current = kinds; }, [kinds]);
  const insertOptions = useMemo(() => {
    return (edge: Pick<CollectorEdge, 'source' | 'target'>) => {
      const from = kinds.get(edge.source), to = kinds.get(edge.target);
      if (from === 'start') return to === 'end' || isRowSink(to) ? sourceOptions : noInsertOptions;
      if (isRowSink(from) || from === 'excel') return noInsertOptions;
      return to === 'end' ? endOptions : processingOptions;
    };
  }, [kinds]);

  const insertNode = useEventCallback((edgeId: string, type: string) => {
    const edge = edges.find(item => item.id === edgeId);
    if (!edge) return;
    const node = makeNode(type as CollectorNodeKind, { x: 0, y: 0 });
    if (type === 'python' && !nodes.some(n => n.id === edge.source && n.data.kind === 'start')) {
      node.data.config = pythonRows(edge.source);
    }
    const next = insertOnEdge(nodes, edges, edgeId, node);
    resetResults();
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelectedNodeId(node.id);
    setPanelRequest(value => value + 1);
  });

  const organizeNodes = () => {
    setNodes(current => organizeWorkflow(current, edges));
  };

  const updateNode = (patch: Record<string, unknown>) => {
    if (!selectedNodeId) return;
    if (patch.config && (testing || testedDate || Object.keys(steps).length)) resetResults();
    setNodes(current => current.map(node => {
      if (node.id !== selectedNodeId) return node;
      if (!patch.config) return { ...node, data: { ...node.data, ...patch } };
      const kind = node.data.kind as CollectorNodeKind;
      const config = { ...configOf(node), ...(patch.config as Record<string, unknown> || {}) };
      return { ...node, data: { ...node.data, ...patch, config, summary: summaryFor(kind, config) } };
    }));
  };

  const deleteNodes = (deleted: CollectorNode[]) => {
    const ids = new Set(deleted.filter(node => !nodeIsProtected(node)).map(node => node.id));
    if (!ids.size) return void message.warning('开始和结束节点不可删除');
    resetResults();
    setNodes(current => current.filter(node => !ids.has(node.id)));
    setEdges(current => current.filter(edge => !ids.has(edge.source) && !ids.has(edge.target)));
    if (selectedNodeId && ids.has(selectedNodeId)) setSelectedNodeId(undefined);
  };

  const connect = (connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) return void message.warning('不能连接到自身');
    if (edges.some(edge => edge.source === connection.source && edge.target === connection.target)) return void message.warning('连接已存在');
    const sourceNode = nodes.find(node => node.id === connection.source);
    const targetNode = nodes.find(node => node.id === connection.target);
    if (sourceNode?.data.kind === 'end') return void message.warning('结束节点不能继续连接');
    if (isRowSink(targetNode?.data.kind) && edges.some(edge=>edge.target===targetNode.id)) return void message.warning('写入节点只能连接一个上游');
    if (targetNode?.data.kind === 'start') return void message.warning('开始节点不能接收输入');
    const next = addEdge(connection, edges) as CollectorEdge[];
    if (hasWorkflowCycle(nodes, next)) return void message.warning('不能创建循环流程');
    resetResults();
    setEdges(next);
  };

  const updateMeta = (patch: Partial<FlowMeta>) => {
    if (patch.dacp || patch.dateOffsetDays !== undefined) resetResults();
    setMeta(current => ({ ...current, ...patch }));
  };

  const save = async (fromAgent = false) => {
    const reject = (reason: string) => { if (!fromAgent) void message.warning(reason); return { ok: false, message: reason }; };
    if (!editing || !canWrite || savingRef.current || testingRef.current || runningId) return reject('当前流程不可保存');
    if (!meta.name.trim()) return reject('请填写流程名称');
    if (!nodes.length) return reject('请至少添加一个流程节点');
    if (hasWorkflowCycle(nodes, edges)) return reject('流程存在循环，请先修正连接');
    const pathError = flowPathCheck(nodes, edges, fromAgent);
    if (pathError) return reject(pathError);
    const schedule = meta.scheduleMode === 'daily-until-success'
      ? { enabled: meta.scheduleEnabled, mode: 'daily-until-success', startAt: meta.startAt, endAt: meta.endAt, intervalMinutes: meta.intervalMinutes, dateOffsetDays: meta.dateOffsetDays, timezone: 'Asia/Shanghai' }
      : { enabled: meta.scheduleEnabled, expression: meta.scheduleExpression, dateOffsetDays: meta.dateOffsetDays, timezone: 'Asia/Shanghai' };
    if (meta.scheduleEnabled && meta.scheduleMode !== 'daily-until-success' && !validCron(meta.scheduleExpression || '')) return reject('请修正 Cron 表达式');
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await collector.save({
        id: selected?.id,
        name: meta.name.trim(),
        source: meta.source,
        table: meta.table,
        enabled: meta.enabled,
        flow: { ...flow, writeMode: meta.writeMode, uploadPolicy: 'manual', schedule },
      });
      notification.success({ title: '流程已保存', placement: 'bottomRight' });
      closeEditor();
      await load();
      return { ok: true, message: '已保存流程', jobId: saved.id };
    } catch (error) {
      notification.error({ title: '保存失败', description: String(error), placement: 'bottomRight' });
      return { ok: false, message: errorMessage(error) };
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const run = async (id: string) => {
    try {
      setRunningId(id);
      notification.open({ key: 'flow-run', title: '流程运行中', duration: 0, placement: 'bottomRight' });
      const result = await collector.run(id, testDate || undefined);
      notification.success({ key: 'flow-run', title: result.state === 'already_succeeded' ? '该账期已完成' : '流程运行成功', placement: 'bottomRight' });
      await load();
    } catch (error) {
      notification.error({ key: 'flow-run', title: '流程未完成', description: errorMessage(error), placement: 'bottomRight' });
      await load(true);
    } finally { setRunningId(''); }
  };

  const previewFlow = async (agent?: AgentWorkflowTest) => {
    if (!nodes.length) { if (!agent) void message.warning('请先添加节点'); return { ok: false, message: '请先添加节点' }; }
    if (testingRef.current || savingRef.current || runningId) return { ok: false, message: '当前已有流程操作进行中' };
    if (agent && !agent.probeDacp) {
      const error = hasWorkflowCycle(nodes, edges) ? '流程存在循环' : flowPathCheck(nodes, edges, true);
      if (error) return { ok: false, retryable: false, message: error };
      const check = agent.check;
      if (check && (typeof check.field !== 'string' || !check.field.trim())) {
        return { ok: false, retryable: false, message: '请用 check.field 和 check.value 指定合计行，无需核对时省略 check' };
      }
      if (typeof check?.groupBy === 'string' && check.groupBy.trim().toLowerCase() === check.field.trim().toLowerCase()) {
        return { ok: false, retryable: false, message: '合计标识不能用作分组字段。每个结果只有一条合计时省略 groupBy 和 expectedGroups，保留 field、value 和 sumFields。' };
      }
    }
    testingRef.current = true;
    const date = agent?.date || (agent?.datePreset === 'yesterday' ? undefined : testDate || undefined);
    const generation = agent?.probeDacp ? testGeneration.current : ++testGeneration.current;
    if (!agent?.probeDacp) { setSteps({}); setTestedDate(date || ''); }
    setTesting(true);
    try {
      const result = await collector.preview(flow, date, step => {
        if (agent?.probeDacp || generation !== testGeneration.current) return;
        setSteps(previous => ({ ...previous, [step.nodeId]: step }));
        if (!agent && (step.state === 'failed' || step.state === 'waiting')) {
          setSelectedNodeId(step.nodeId);
          setPanelRequest(value => value + 1);
        }
      }, agent);
      const outcome = result.steps ?? [];
      const failure = outcome.find(step => step.state === 'failed' || step.state === 'waiting');
      const failed = Boolean(failure);
      const checkNode = agent?.check?.nodeId;
      const needsTotals = !agent?.probeDacp && (agent?.check?.groupBy || agent?.check?.sumFields?.length);
      const expected = checkNode ? [checkNode] : agent?.nodeIds;
      const verified = needsTotals && new Set(outcome.filter(step => step.detail?.check?.passed === true).map(step => step.nodeId));
      const mismatch = outcome.some(step => step.detail?.check?.passed === false)
        || Boolean(verified && (!verified.size || expected?.some(id => !verified.has(id))));
      const invalidWrite = outcome.some(step => step.detail?.writePreflight?.some(check => !check.ok));
      const tested = outcome.some(step => step.state === 'succeeded' && (agent?.probeDacp ? step.nodeId === 'dacp-probe'
        : nodes.some(node => node.id === step.nodeId && !nodeIsProtected(node))));
      if (!agent?.probeDacp && generation === testGeneration.current) setTestedDate(result.taskdate);
      if (generation === testGeneration.current) {
        if (mismatch || invalidWrite || agent && (failed || !tested)) notification.warning({title:invalidWrite ? '写入参数校验未通过' : mismatch && !failed ? '合计与明细核对未通过' : '部分流程测试未完成',description:result.taskdate,placement:'bottomRight'});
        else notification.success({title:'流程测试完成',description:result.taskdate,placement:'bottomRight'});
      }
      const ok = !agent || tested && !failed && !mismatch && !invalidWrite;
      const reason = (failure?.detail?.error || failure?.detail?.reason || '节点未完成').slice(0, 180);
      const limited = ok && !agent?.probeDacp && checkNode && agent?.nodeIds?.some(id => id !== checkNode);
      const success = limited ? `流程测试完成，仅核对了 ${checkNode}` : '流程测试完成';
      const response = { ok, message: ok ? success : invalidWrite ? '写入参数校验未通过，业务表未写入' : failure ? `${failure.nodeId}：${reason}` : mismatch ? '合计与明细核对未通过' : '没有成功测试的业务节点', taskdate: result.taskdate,
        hint: limited ? '逐个核对所有选中节点时省略 check.nodeId' : undefined,
        steps: outcome.filter(step => agent?.probeDacp ? step.nodeId === 'dacp-probe' : !nodes.some(node => node.id === step.nodeId && nodeIsProtected(node))).map(step => ({
          nodeId: step.nodeId, label: agent?.probeDacp ? '集市连接' : String(nodes.find(node => node.id === step.nodeId)?.data.label ?? step.nodeId).slice(0, 100), state: step.state,
          rowCount: step.detail?.rowCount, route: step.detail?.route, reason: (step.detail?.error ?? step.detail?.reason)?.slice(0, 200),
          writePreflight: step.detail?.writePreflight?.map(check => ({ ...check, error: check.error?.slice(0, 400) })),
          check: step.detail?.check && { ...step.detail.check, sample: step.detail.check.sample?.slice(0, 500) },
          sample: step.detail?.sample?.slice(0, 500),
        })) };
      if (new TextEncoder().encode(JSON.stringify(response)).length > 26_000) {
        response.steps = response.steps.map(step => ({ ...step, label: step.label.slice(0, 30), sample: undefined,
          check: step.check && { ...step.check, sample: undefined, groups: step.check.groups?.map(group => ({ ...group, mismatches: group.mismatches.slice(0, 1) })) } }));
      }
      return response;
    } catch (error) {
      const description = errorMessage(error);
      if (generation === testGeneration.current) notification.error({title:'流程测试未完成', description,placement:'bottomRight'});
      return { ok: false, message: description };
    } finally {
      testingRef.current = false;
      if (generation === testGeneration.current) setTesting(false);
    }
  };

  const transfer = async (action: 'sync'|'download'|'export'|'import', id?: string) => {
    setTransferBusy(true);
    try {
      const result = await collector.transfer({ action, id, text: action === 'import' ? pasteText : undefined });
      if (action === 'export') await navigator.clipboard.writeText(result.text || '');
      if (action === 'import') { setPasteOpen(false); setPasteText(''); }
      notification.success({ title: { sync: '已同步到云端', download: '已下载到本机', export: '流程已复制', import: '已粘贴创建本机流程' }[action], placement: 'bottomRight' });
      if ((action === 'download' || action === 'import') && scope !== 'local') setScope('local');
      else await load();
    } catch (error) { notification.error({ title: '操作失败', description: String(error), placement: 'bottomRight' }); }
    finally { setTransferBusy(false); }
  };
  const showLogs = (id: string) => {
    void WorkflowLogs.preload();
    setLogJobId(id); setLogsOpen(true);
  };

  const inspectWorkflow = async (args: unknown) => {
    const query = objectOf(args) ?? {};
    if ((typeof query.flowId === 'string' && query.flowId.trim()) || (typeof query.flowName === 'string' && query.flowName.trim())) {
      const owned = (await collector.jobs(query.scope === 'cloud' ? 'cloud' : 'local')).items;
      const flowId = typeof query.flowId === 'string' ? query.flowId.trim() : '';
      const matches = owned.filter(job => flowId ? job.id === flowId : job.name === String(query.flowName).trim());
      if (matches.length !== 1) return { ok: false, retryable: false,
        message: matches.length ? '有同名流程，请使用流程 ID' : '该位置未找到流程',
        candidates: matches.slice(0, 25).map(({ id, name, source, table }) => ({ id, name, source, table })) };
      const job = matches[0];
      return { ok: true, name: job.name, dacp: dacpBinding(job.flow.dacp), schedule: job.flow.schedule,
        targets: job.flow.nodes.filter(node => node.data.kind === 'write').map(node => {
          const config = configOf(node);
          return { table: config.table, datasetId: config.datasetId, datasetName: config.datasetName, mode: config.mode };
        }) };
    }
    return { ok: false, retryable: false, message: '请提供已有流程名称或流程 ID。查表请用 find_workflow_target' };
  };

  const findWorkflowTarget = async (args: unknown, runId?: string) => {
    if (!runId || checkedTargets.current?.runId !== runId) {
      checkedTargets.current = runId ? new WorkflowTargets(runId) : undefined;
    }
    const query = objectOf(args) ?? {};
    if (typeof query.table !== 'string' || !query.table.trim()) return { ok: false, retryable: false, message: '请提供待核对的表名' };
    const needle = query.table.trim().toLowerCase();
    const requestedConnection = typeof query.connection === 'string' ? query.connection.trim() : '';
    const completeLookup = checkedTargets.current?.lookup(needle, requestedConnection);
    const registered = (await api.request<{items: ReadConnection[]}>('/api/v1/data-connections')).items ?? [];
    const available = requestedConnection ? registered.filter(connection => connection.id === requestedConnection || connection.name === requestedConnection) : registered;
    const examined = available.slice(0, 8);
    const results = await Promise.allSettled(examined.map(async connection => ({ connection,
      tables: (await api.request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(connection.datasetId)}/tables`)).tables })));
    const matches = results.flatMap(result => result.status === 'fulfilled'
      ? result.value.tables.filter(table => table.toLowerCase() === needle).map(table => ({
        id: result.value.connection.id, name: result.value.connection.name, datasetId: result.value.connection.datasetId,
        table, writeConfig: { datasetId: result.value.connection.datasetId, table }
      })) : []);
    const complete = available.length === examined.length && results.every(result => result.status === 'fulfilled');
    if (complete) completeLookup?.(matches);
    return { ok: true, message: !complete ? '仅核对了部分连接，请指定业务连接继续核对'
      : requestedConnection && !available.length ? '未找到指定业务连接'
      : matches.length ? `已找到 ${matches.length} 张同名表` : '已检查可访问连接，未找到该表',
      connectionFound: requestedConnection ? available.length > 0 : undefined, matches,
      checked: results.filter(result => result.status === 'fulfilled').length, complete };
  };

  useAgentPage('collector', active && canWrite ? {
    fingerprint: () => JSON.stringify({ revision: draftVersion.current, editing, id: selected?.id, meta, testDate,
      nodes: nodes.map(node => [node.id, node.data.kind, node.data.label, node.data.config]), edges: edges.map(edge => [edge.source, edge.target, edge.sourceHandle, edge.targetHandle]) }),
    snapshot: () => ({
      actionsAvailable: !saving && !testing && !runningId,
      draftVersion: draftVersion.current,
      flowId: editing ? selected?.id : undefined,
      editing,
      testDate: testDate || undefined,
      dateOffsetDays: meta.dateOffsetDays,
      dacp: editing ? dacpBinding(meta.dacp) : undefined,
      savedFlows: jobs.slice(0, 25).map(job => ({ id: job.id, name: job.name, scope: job.scope, source: job.source, table: job.table })),
      dataConnections: connections.slice(0, 80).map(connection => ({ id: connection.id, name: connection.name })),
      name: editing ? meta.name : undefined,
      selectedNodeId: editing ? selectedNodeId : undefined,
      nodes: editing ? nodes.map(node => ({
        id: node.id, kind: node.data.kind, label: node.data.label, position: node.position,
        config: Object.fromEntries(Object.entries(configOf(node)).filter(([key]) => key !== 'applied' && !/password|credential|token|secret|api.?key/i.test(key))),
      })) : [],
      edges: editing ? edges.map(({ source, target, sourceHandle, targetHandle }) => ({ source, target, sourceHandle, targetHandle })) : [],
    }),
    apply: (name, args, runId) => {
      if (savingRef.current || testingRef.current || runningId) return { ok: false, message: '当前流程不可操作' };
      if (name === 'inspect_workflow') {
        const query = objectOf(args);
        if (query?.table && !query.flowId && !query.flowName) return findWorkflowTarget(query, runId);
        return inspectWorkflow(args);
      }
      if (name === 'find_workflow_target') return findWorkflowTarget(args, runId);
      if (name === 'test_workflow') return editing ? previewFlow(workflowTest(args)) : { ok: false, retryable: false, message: '请先打开或创建流程草稿' };
      if (name === 'save_workflow') return save(true);
      if (name !== 'draft_workflow') return { ok: false, message: '当前流程不可编辑' };
      const items = objectOf(args)?.nodes;
      const newChain = !editing || (!selected && isStarterFlow(nodes, edges) && Array.isArray(items)
        && items.every(item => !nodes.some(node => node.id === objectOf(item)?.id)));
      const draft = workflowDraft(args, agentKinds, newChain ? [] : nodes, makeNode, newChain ? [] : edges);
      const checked = checkedTargets.current;
      if (checked && checked.runId === runId) {
        for (const node of draft.nodes) {
          if (draft.updated.has(node.id)) node.data.config = checked.bind(node.data.kind, configOf(node));
        }
      }
      const error = flowPathCheck(draft.nodes, draft.edges, true);
      if (error) return { ok: false, retryable: false, message: error };
      if (!editing) open();
      draftVersion.current++;
      const nextNodes: CollectorNode[] = (newChain ? organizeWorkflow(draft.nodes, draft.edges) : draft.nodes).map(node => ({
        ...node, data: { ...node.data, summary: summaryFor(node.data.kind as CollectorNodeKind, configOf(node)) },
      }));
      setNodes(nextNodes);
      setEdges(draft.edges);
      setSelectedNodeId(nextNodes.some(node => node.id === selectedNodeId) ? selectedNodeId
        : nextNodes.find(node => !nodeIsProtected(node) && node.data.kind !== 'comment')?.id ?? nextNodes[0]?.id);
      setPanelRequest(value => value + 1);
      const dacp = dacpBinding(objectOf(args)?.dacp);
      if (draft.name || Object.keys(dacp).length) setMeta(previous => ({ ...previous, name: draft.name || previous.name, dacp: { ...previous.dacp, ...dacp } }));
      testGeneration.current++;
      setSteps({});
      return { ok: true, message: '已更新画布草稿', nodes: nextNodes.map(node => ({ id: node.id, label: node.data.label, kind: node.data.kind })), edges: draft.edges.length };
    },
  } : undefined);

  if (editing) {
    return (
      <div className="workflow-editor-shell">
        <header className="workflow-editor-header">
          <div className="workflow-editor-title">
            <Button type="text" icon={<ArrowLeftOutlined />} onClick={closeEditor}>返回流程列表</Button>
            <span className="workflow-editor-divider" />
            <Input className="workflow-name-input" variant="borderless" value={meta.name} onChange={event => updateMeta({ name: event.target.value })} aria-label="流程名称" />
            <Tag color="blue">本机</Tag>

          </div>
          <div className="workflow-editor-actions">
            <span className="workflow-enabled-control"><span>启用</span><Switch size="small" checked={meta.enabled} onChange={enabled => updateMeta({ enabled })} /></span>
            <Button aria-label="流程设置" icon={<SettingOutlined />} onClick={() => { setSelectedNodeId(undefined); setPanelRequest(value => value + 1); }}>流程设置</Button>
            <StringPicker type="date" aria-label="测试账期" value={testDate} onChange={date => { resetResults(); setTestDate(date); }} style={{ width: 150 }} />
            <Button aria-label="测试" loading={testing} icon={<PlayCircleOutlined />} onClick={() => void previewFlow()}>{testing ? '测试中' : '测试'}</Button>
            <Button type="primary" aria-label="保存流程" icon={<SaveOutlined />} loading={saving} disabled={!canWrite || testing} onClick={() => void save()}>保存流程</Button>
          </div>
        </header>
        <div className="workflow-editor-body">
          <WorkflowCanvas
            nodes={canvasNodes}
            edges={edges}
            definitions={nodeDefinitions}
            selectedNodeId={selectedNodeId}
            onNodesChange={changes => onNodesChange(changes.filter(change => change.type !== 'remove' || !nodes.some(node => node.id === change.id && nodeIsProtected(node))) as Parameters<typeof onNodesChange>[0])}
            onEdgesChange={changes => {
              if (changes.some(change => change.type !== 'select')) resetResults();
              onEdgesChange(changes as Parameters<typeof onEdgesChange>[0]);
            }}
            onConnect={connect}
            onSelectNode={node => setSelectedNodeId(node?.id)}
            onDeleteNodes={deleted => deleteNodes(deleted as unknown as CollectorNode[])}
            onAddNode={addNode}
            onInsertNode={insertNode}
            insertOptions={insertOptions}
            showProperties={panelRequest}
            onOrganize={organizeNodes}
            isNodeDeletable={nodeIsDeletable}
            isValidConnection={connection => Boolean(connection.source && connection.target && connection.source !== connection.target && !edges.some(edge => edge.source === connection.source && edge.target === connection.target))}
            renderProperties={node => (
              <NodeProperties
                key={node.id + node.data.kind}
                node={node as CollectorNode}
                nodes={nodes}
                edges={edges}
                onChange={updateNode}
                onReplace={kind => replaceNode(node as CollectorNode, kind)}
                step={steps[node.id]}
                testedDate={testedDate}
                connections={connections}
                datasets={datasets}
                tables={tables[selectedDatasetId] || []}
                onOpenTables={() => void loadTables(selectedDatasetId)}
                defaultPythonPath={defaultPythonPath}
                onDelete={() => deleteNodes([node as CollectorNode])}
              />
            )}
            renderEmptyProperties={<FlowSettingsPanel meta={meta} onChange={updateMeta} />}
            canWrite={canWrite && !testing && !saving}
          />
        </div>
        <Drawer title="Python 环境" open={runtimeOpen} onClose={() => setRuntimeOpen(false)}><RuntimePanel /></Drawer>
      </div>
    );
  }

  return (
    <div className="workspace-stack collector-list-workspace">
      <div className="toolbar">
        <TaskLocation label="流程位置" value={scope} onChange={setScope} />
        <Button disabled={!canWrite} onClick={() => setPasteOpen(true)}>粘贴创建</Button>
        <StringPicker type="date" aria-label="运行账期" value={testDate} onChange={setTestDate} style={{ width: 150 }} />
        <Button type="primary" aria-label="新建流程" icon={<PlusOutlined />} disabled={!canWrite} onClick={() => open()}>新建流程</Button>
        <Button icon={<SettingOutlined />} onClick={() => setRuntimeOpen(true)}>Python 环境</Button>
        <div className="toolbar-spacer" />
        <Button onClick={() => void load()}>刷新</Button>
      </div>
      <Table
        rowKey="id"
        size="small"
        dataSource={jobs}
        scroll={{ x: 900, y: 'calc(100dvh - 250px)' }}
        columns={[
          { title: '流程名称', dataIndex: 'name' },
          { title: '位置', align: 'center', render: () => <Tag color={scope === 'local' ? 'blue' : 'purple'}>{scope === 'local' ? '本机' : '云端'}</Tag> },
          { title: '写入目标', ellipsis: true, render: (_, job: CollectorJob) => Array.isArray(job.flow?.nodes) && job.flow.nodes
            .filter(node => outputKinds.includes(node?.data?.kind as CollectorNodeKind))
            .map(node => node.data.kind === 'write' ? valueOf(node, 'table') : valueOf(node, 'outputPath').split(/[\\/]/).pop())
            .filter(Boolean).join('、') || '—' },
          { title: '最近状态', dataIndex: 'status', align: 'center', render: (value: string) => <Tag>{({ idle: '未运行', succeeded: '成功', failed: '失败', waiting: '等待数据', running: '运行中', interrupted: '已中断' } as Record<string, string>)[value] || value || '未运行'}</Tag> },
          { title: '下次执行', dataIndex: 'nextRunAt', align: 'center', width: 160, render: (value: CollectorJob['nextRunAt'], job: CollectorJob) => {
            if (scope === 'cloud') return '—';
            if (job.configurationError) return <Tooltip title={job.configurationError}><Tag color="warning">配置待修复</Tag></Tooltip>;
            if (!job.flow?.schedule?.enabled) return '手动运行';
            if (!job.enabled) return '已停用';
            return value == null ? '无执行时间' : new Date(value * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
          } },
          { title: '启用', dataIndex: 'enabled', align: 'center', render: (value: boolean) => <Switch checked={value} size="small" disabled /> },
          {
            title: '操作', align: 'center', fixed: 'right', width: scope === 'cloud' ? 72 : 148,
            render: (_, job: CollectorJob) => scope === 'cloud' ? (
              <Tooltip title="下载到本机" trigger={['hover', 'focus']}>
                <Button type="link" aria-label="下载到本机" icon={<CloudDownloadOutlined />} loading={transferBusy} disabled={!canWrite} onClick={() => void transfer('download', job.id)} />
              </Tooltip>
            ) : (
              <div className="workflow-row-actions">
                <Tooltip title="编辑" trigger={['hover', 'focus']}>
                  <Button type="link" aria-label="编辑" icon={<EditOutlined />} onClick={() => open(job)} />
                </Tooltip>
                <Tooltip title="运行" trigger={['hover', 'focus']}>
                  <Button type="link" aria-label="运行" icon={<PlayCircleOutlined />} loading={runningId === job.id} disabled={!canWrite || !!runningId || Boolean(job.configurationError)} onClick={() => void run(job.id)} />
                </Tooltip>
                <Tooltip title="日志" trigger={['hover', 'focus']}>
                  <Button type="link" aria-label="日志" icon={<FileTextOutlined />} onClick={() => void showLogs(job.id)} />
                </Tooltip>
                <Dropdown trigger={['click']} placement="bottomRight" autoFocus menu={{
                  items: [
                    { key: 'export', label: '复制', icon: <CopyOutlined />, disabled: transferBusy, onClick: () => void transfer('export', job.id) },
                    { key: 'sync', label: '同步云端', icon: <CloudUploadOutlined />, disabled: !canWrite || transferBusy, onClick: () => void transfer('sync', job.id) },
                  ],
                }}>
                  <Button type="link" aria-label="更多操作" title="更多操作" aria-haspopup="menu" icon={<EllipsisOutlined />} />
                </Dropdown>
              </div>
            ),
          },
        ]}
      />
      <Modal title="粘贴创建流程" open={pasteOpen} centered onCancel={() => setPasteOpen(false)} onOk={() => void transfer('import')} confirmLoading={transferBusy}><Input.TextArea aria-label="流程 JSON" value={pasteText} onChange={event => setPasteText(event.target.value)} rows={12} /></Modal>
      <Modal
        title="流程日志" open={logsOpen} centered width={980} onCancel={() => setLogsOpen(false)} footer={null} destroyOnHidden
        styles={{ body: { height: 'min(65dvh, calc(100dvh - 120px))', display: 'flex', flexDirection: 'column', overflow: 'hidden' } }}
      >
        {logsOpen && <WorkflowLogs jobId={logJobId} />}
      </Modal>
      <Drawer title="Python 环境" open={runtimeOpen} onClose={() => setRuntimeOpen(false)}><RuntimePanel /></Drawer>
    </div>
  );
}

function FlowSettingsPanel({ meta, onChange }: { meta: FlowMeta; onChange: (patch: Partial<FlowMeta>) => void }) {
  const setDacp = (key: keyof typeof dacpFields | 'limit', value: string) => onChange({ dacp: { ...meta.dacp, [key]: value } });
  const sourceOutsideList = Boolean(meta.dacp.dsName && !dacpSourceOptions.some(option => option.value === meta.dacp.dsName));
  const env = meta.dacp.env || initialMeta.dacp.env;
  const runEnv = meta.dacp.runEnv || initialMeta.dacp.runEnv;
  const runEnvOutsideList = !dacpRunEnvOptions.some(option => option.value === runEnv);
  return (
    <div className="workflow-settings-panel">
      <details className="workflow-shared-settings">
        <summary>DACP 连接</summary>
        <label className="workflow-field">
          <span>数据源名称</span>
          <Select
            aria-label="数据源名称"
            aria-invalid={sourceOutsideList}
            status={sourceOutsideList ? 'error' : undefined}
            options={dacpSourceOptions}
            optionRender={({data}) => <span className="workflow-market-option"><span>{data.label}</span><code>{data.value}</code></span>}
            value={meta.dacp.dsName || undefined}
            placeholder="请选择数据源"
            onChange={value => setDacp('dsName', value)}
          />
        </label>
        <div className="workflow-field-grid">
          <label className="workflow-field"><span>首选环境</span>
            <Select aria-label="首选环境" value={env} options={[{value:'prod',label:'生产'},{value:'dev',label:'开发'}]} onChange={value => setDacp('env', value)} />
          </label>
          <label className="workflow-field">
            <span>运行环境</span>
            <Select
              aria-label="运行环境"
              aria-invalid={runEnvOutsideList}
              status={runEnvOutsideList ? 'error' : undefined}
              options={dacpRunEnvOptions}
              value={runEnv}
              onChange={value => setDacp('runEnv', value)}
            />
          </label>
        </div>
        <label className="workflow-field"><span>模式</span><Input value={meta.dacp.dsSchema || ''} onChange={event => setDacp('dsSchema', event.target.value)} /></label>
        <label className="workflow-field"><span>团队名</span><Input value={meta.dacp.teamName || ''} onChange={event => setDacp('teamName', event.target.value)} /></label>
        <div className="workflow-field-grid">
          <label className="workflow-field"><span>队列名</span><Input value={meta.dacp.queueName || ''} placeholder="选填" onChange={event => setDacp('queueName', event.target.value)} /></label>
          <label className="workflow-field">
            <Tooltip title="LISTAGG 使用 RS（行）和 US（列）分隔。超出行数上限时停止，避免写入部分结果。"><span>行数上限</span></Tooltip>
            <InputNumber min={1} max={1_000_000} precision={0} aria-label="集市行数上限" value={meta.dacp.limit ? Number(meta.dacp.limit) : null}
              placeholder={String(defaultDacpLimit)} onChange={value => setDacp('limit', value == null ? '' : String(value))} />
          </label>
        </div>
      </details>
      <div className="workflow-section-heading"><strong>调度</strong><Switch size="small" checked={meta.scheduleEnabled} onChange={scheduleEnabled => onChange({ scheduleEnabled })} /></div>
      <label className="workflow-field"><span>默认账期</span><Select value={meta.dateOffsetDays ?? -1} options={[{ value: -1, label: '昨天' }, { value: 0, label: '今天' }, { value: -2, label: '前天' }]} onChange={dateOffsetDays => onChange({ dateOffsetDays })} /></label>
      {meta.scheduleEnabled && <>
        <label className="workflow-field"><span>调度方式</span><Select value={meta.scheduleMode} options={[{ value: 'daily-until-success', label: '每天重试至成功' }, { value: 'cron', label: 'Cron' }]} onChange={scheduleMode => onChange({ scheduleMode, scheduleExpression: meta.scheduleExpression || '0 9 * * *' })} /></label>
        {meta.scheduleMode === 'daily-until-success' ? <><div className="workflow-field-grid"><label className="workflow-field"><span>开始时间</span><StringPicker type="time" value={meta.startAt} onChange={startAt => onChange({ startAt })} /></label><label className="workflow-field"><span>结束时间</span><StringPicker type="time" value={meta.endAt} onChange={endAt => onChange({ endAt })} /></label></div><label className="workflow-field"><span>重试间隔（分钟）</span><InputNumber min={1} max={1440} value={meta.intervalMinutes} onChange={value => onChange({ intervalMinutes: value || 60 })} /></label></> : <CronEditor value={meta.scheduleExpression || '0 9 * * *'} onChange={scheduleExpression => onChange({ scheduleExpression })} />}
      </>}
    </div>
  );
}

function NodeProperties({ node, nodes, edges, onReplace, onChange, step, testedDate, connections, datasets, tables, onOpenTables, defaultPythonPath, onDelete }: { node: CollectorNode; nodes: CollectorNode[]; edges: CollectorEdge[]; onReplace: (kind: CollectorNodeKind) => void; onChange: (patch: Record<string, unknown>) => void; step?: TestStep; testedDate: string; connections: ReadConnection[]; datasets: DatasetOption[]; tables: string[]; onOpenTables: () => void; defaultPythonPath: string; onDelete: () => void }) {
  const kind = node.data.kind as CollectorNodeKind;
  const definition = definitionOf(kind);
  const options = outputKinds.includes(kind) ? outputOptions : sourceKinds.includes(kind) ? sourceOptions : [];
  const upstreamId = edges.find(edge => edge.target === node.id)?.source;
  const fromStart = nodes.some(n => n.id === upstreamId && n.data.kind === 'start');
  const field = (key: string, label: string, placeholder?: string) => <label className="workflow-field"><span>{label}</span><Input value={valueOf(node, key)} placeholder={placeholder} onChange={event => onChange({ config: { [key]: event.target.value } })} /></label>;
  const textArea = (key: string, label: string, placeholder: string, rows = 10, language = 'sql') => <ScriptEditor label={label} language={language} hint={placeholder} rows={rows} value={valueOf(node,key)} onChange={value => onChange({config:{[key]:value}})} />;
  const upstream = useMemo(() => kind === 'python' ? upstreamNodeIds(node.id, edges) : undefined, [node.id, kind, edges]);
  const variables = !upstream ? [] : nodes.filter(item => item.data.kind !== 'comment' && upstream.has(item.id)).flatMap(item => {
    const config = configOf(item);
    const names = item.data.kind === 'start' ? ['taskid', 'taskdate', 'runDate'] : Array.isArray(config.outputs) ? config.outputs.map(value => String(value.name)) : ['system-source','source','sql'].includes(String(item.data.kind)) ? ['rows','columns','rowCount'] : item.data.kind === 'report-analysis' ? ['report','analyses','rows','rowCount','totalRows','analyzedRows','complete'] : ['text-source','spreadsheet-source','json-source'].includes(String(item.data.kind)) ? ['rows','columns','rowCount','files'] : ['rows','rowCount','files','path'];
    return names.map(name => ({ value: `{{${item.id}.${name}}}`, label: `${item.data.label || labelOf(String(item.data.kind))} · ${name}` }));
  });
  const jsonField = (key: string, label: string, fallback: unknown) => <JsonConfigField key={`${node.id}-${key}`} label={label} value={configOf(node)[key] ?? fallback} onChange={value => onChange({ config: { [key]: value } })} />;

  return (
    <div className="workflow-node-properties">
      <div className="workflow-node-tools">
        <Input aria-label="节点名称" value={String(node.data.label || definition?.label || '')} onChange={event => onChange({ label: event.target.value })} />
        {options.length > 0 && <Dropdown trigger={['click']} menu={{
          items: options.filter(item => item.type !== kind).map(item => ({ key: item.type, icon: item.icon, label: item.label })),
          onClick: ({ key }) => onReplace(key as CollectorNodeKind),
        }}>
          <Button type="text" aria-label="切换节点类型" title="切换节点类型" icon={<SwapOutlined />} />
        </Dropdown>}
        <WorkflowDeleteButton disabled={nodeIsProtected(node)} onClick={onDelete} />
      </div>
      {kind === 'source' && <>
        {textArea('sql', 'SQL 脚本', '支持 ${taskdate}、${taskid}、${pdtaskid} 等日期变量', 9)}
      </>}
      {['spreadsheet-source','text-source','json-source'].includes(kind) && <FileSourcePanel kind={kind} config={configOf(node)} change={config=>onChange({config})} />}
      {kind === 'sql' && <>{field('databasePath', '数据库路径')}<label className="workflow-field"><span>数据库类型</span><Select aria-label="数据库类型" value={valueOf(node,'databaseType') || 'sqlite'} options={[{value:'sqlite',label:'SQLite'},{value:'duckdb',label:'DuckDB'}]} onChange={databaseType=>onChange({config:{databaseType}})} /></label>{textArea('sql', 'SQL 脚本', '', 10)}{jsonField('parameters', 'SQL 参数', [])}</>}
      {kind === 'excel-write' && <>
        <WorkflowPath kind="excel-write" label="输出文件" value={valueOf(node, 'outputPath')} onChange={outputPath => onChange({config:{outputPath}})} />
        {field('sheet', '工作表', 'Sheet1')}
        <label className="workflow-section-heading"><span>允许覆盖同名文件</span><Switch size="small" aria-label="允许覆盖同名文件" checked={configOf(node).overwrite === true} onChange={overwrite => onChange({config:{overwrite}})} /></label>
      </>}
      {kind === 'excel' && <><WorkflowPath kind="excel" label="模板路径" value={valueOf(node, 'templatePath')} onChange={templatePath => onChange({config:{templatePath}})} /><WorkflowPath kind="excel-write" label="输出路径" value={valueOf(node, 'outputPath')} onChange={outputPath => onChange({config:{outputPath}})} />{jsonField('bindings', '单元格绑定', [{ sheet: '', cell: 'B3', value: '' }])}</>}
      {kind === 'python' && <PythonScriptPanel parentId={!fromStart ? upstreamId : undefined} node={node} onChange={onChange} defaultPythonPath={defaultPythonPath} textArea={textArea} variables={variables} />}
      {kind === 'report-analysis' && <><label className="workflow-field"><span>报表</span><Input readOnly value={valueOf(node, 'reportName')} /></label>{jsonField('analyses', '统计步骤', [])}</>}
      {kind === 'comment' && <label className="workflow-field"><span>注释内容</span><Input.TextArea rows={6} value={valueOf(node, 'text')} onChange={event => onChange({ config: { text: event.target.value } })} /></label>}
      {kind === 'condition' && <><label className="workflow-field"><span>判断方式</span><Select value={valueOf(node,'mode') || 'gate'} options={[{value:'gate',label:'满足条件才继续'},{value:'filter',label:'筛选匹配行'}]} onChange={mode => onChange({config:{mode}})} /></label>{field('field', '判断字段', 'amount')}<label className="workflow-field"><span>运算符</span><Select value={valueOf(node, 'op') || 'exists'} options={[{ value: 'exists', label: '有值' }, { value: 'eq', label: '等于' }, { value: 'neq', label: '不等于' }, { value: 'contains', label: '包含' }, { value: 'gt', label: '大于' }, { value: 'gte', label: '大于等于' }, { value: 'lt', label: '小于' }, { value: 'lte', label: '小于等于' }]} onChange={op => onChange({ config: { op } })} /></label>{field('value', '比较值')}</>}
      {kind === 'system-source' && <>
        <label className="workflow-field"><span>数据库连接</span><Select aria-label="数据库连接" showSearch optionFilterProp="label" value={valueOf(node,'connectionId') || undefined} placeholder="请选择连接" options={connections.map(c=>({value:c.id,label:c.name}))} onChange={connectionId => onChange({ config: { connectionId, table: '' } })} /></label>
        <label className="workflow-field"><span>读取方式</span><Select aria-label="读取方式" value={valueOf(node,'mode') || 'table'} options={[{value:'table',label:'数据表'},{value:'sql',label:'SQL 查询'}]} onChange={mode=>onChange({config:{mode}})} /></label>
        {valueOf(node,'mode')==='sql' ? textArea('sql','查询 SQL','单表 SELECT，可使用流程日期变量',12) : <label className="workflow-field"><span>数据表</span><Select aria-label="数据表" onOpenChange={open => { if (open) onOpenTables(); }} disabled={!valueOf(node,'connectionId')} showSearch optionFilterProp="label" placeholder="请选择数据表" value={valueOf(node,'table') || undefined} options={tables.map(value=>({value,label:value}))} onChange={table=>onChange({config:{table}})} /></label>}
      </>}
      {kind === 'write' && <>
        <label className="workflow-field"><span>目标数据库</span><Select aria-label="目标数据库" showSearch optionFilterProp="label" value={writeDatasetId(node, datasets, connections) || valueOf(node, 'datasetName') || undefined} placeholder="选择目标数据库" options={datasets.map(item => ({ value: item.id, label: connections.find(connection => connection.datasetId === item.id)?.name || item.name }))} onChange={datasetId => onChange({ config: { datasetId, datasetName: undefined, table: '' } })} /></label>
        <label className="workflow-field"><span>目标表</span><Select aria-label="目标表" disabled={!writeDatasetId(node,datasets,connections)} onOpenChange={open => { if (open) onOpenTables(); }} showSearch optionFilterProp="label" value={valueOf(node, 'table') || undefined} placeholder="选择目标表" options={tables.map(value => ({ value, label: value }))} onChange={table => onChange({ config: { table } })} /></label>
      </>}
      {kind === 'write' && <>
        <label className="workflow-field"><span>写入模式</span><Select value={valueOf(node, 'mode') || 'append'} options={[{ value: 'append', label: '追加写入' }, { value: 'replace', label: '替换整表' }, { value: 'period-replace', label: '仅覆盖本次账期' }, { value: 'upsert', label: '更新写入' }]} onChange={mode => onChange({ config: { mode } })} /></label>
        {valueOf(node, 'mode') === 'period-replace' && <>{field('periodField', '账期字段', '账期')}<label className="workflow-field"><span>账期格式</span><Select value={valueOf(node, 'periodFormat') || 'compact'} options={[{value:'compact',label:'YYYYMMDD'},{value:'iso',label:'YYYY-MM-DD'}]} onChange={periodFormat => onChange({config:{periodFormat}})} /></label></>}
      </>}
      {step && <WorkflowStepOutput step={step} date={testedDate} label={String(node.data.label || definition?.label || '节点')} />}
    </div>
  );
}

function WorkflowPath({ kind, value, label, placeholder = 'C:/data/结果_${taskid}.xlsx', onChange }: {
  kind: CollectorNodeKind; value: string; label: string; placeholder?: string; onChange: (path: string) => void;
}) {
  const { notification } = App.useApp();
  const [busy, setBusy] = useState(false);
  const choose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = await collector.chooseFile(kind);
      if (path) onChange(path);
    } catch (error) {
      notification.error({ title: '选择文件失败', description: errorMessage(error), placement: 'bottomRight' });
    } finally { setBusy(false); }
  };
  const input = useRef<import('antd').InputRef>(null);
  const insert = (token: string) => {
    const field = input.current?.input;
    const start = field?.selectionStart ?? value.length;
    const end = field?.selectionEnd ?? start;
    onChange(value.slice(0, start) + token + value.slice(end));
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(start + token.length, start + token.length);
    });
  };
  return <div className="workflow-field">
    <div className="workflow-path-label"><span>{label}</span>
      <DateVariableButton label={label} onInsert={insert} />
    </div>
    <Space.Compact block>
      <Input ref={input} aria-label={label} title={value} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
      <Button aria-label={'选择' + label} title={'选择' + label} icon={<FolderOpenOutlined />} loading={busy} onClick={() => void choose()} />
    </Space.Compact>
  </div>;
}

function FileSourcePanel({kind,config,change}: {kind:string;config:Record<string,unknown>;change:(config:Record<string,unknown>)=>void}) {
  const toggle = (key:string,label:string,defaultValue=false) => <label className="workflow-section-heading"><span>{label}</span><Switch aria-label={label} size="small" checked={Boolean(config[key] ?? defaultValue)} onChange={value=>change({[key]:value})} /></label>;
  const text = (key:string,label:string,placeholder:string) => <label className="workflow-field"><span>{label}</span><Input value={String(config[key] ?? '')} placeholder={placeholder} onChange={event=>change({[key]:event.target.value})} /></label>;
  const ext = kind === 'spreadsheet-source' ? 'xlsx' : kind === 'text-source' ? 'csv' : 'json';
  return <>
    <WorkflowPath label="文件路径" kind={kind as CollectorNodeKind} value={String(config.path ?? '')} onChange={path => change({path})} placeholder={'C:/data/结果_${taskid}*.' + ext} />
    {toggle('pathsOnly','仅输出文件路径')}
    {!config.pathsOnly && kind === 'spreadsheet-source' && <>
      {text('sheet','工作表','默认第一张工作表')}
      <label className="workflow-field"><span>表头行号</span><InputNumber min={1} precision={0} value={Number(config.headerRow ?? 1)} onChange={value=>change({headerRow:value ?? 1})} /></label>
    </>}
    {!config.pathsOnly && kind === 'text-source' && <>
      <label className="workflow-field"><span>分隔符</span><AutoComplete aria-label="分隔符" value={String(config.delimiter ?? '')} placeholder="自动，或输入一个字符" options={[{value:',',label:'逗号'},{value:'\\t',label:'制表符'},{value:'|',label:'竖线'},{value:';',label:'分号'}]} onChange={delimiter=>change({delimiter})} /></label>
      <label className="workflow-field"><span>编码</span><Select value={String(config.encoding || 'utf-8-sig')} options={['utf-8-sig','gb18030','utf-16'].map((value,i)=>({value,label:['UTF-8','GBK / GB18030','UTF-16'][i]}))} onChange={encoding=>change({encoding})} /></label>
      {toggle('header','首行是表头',true)}{toggle('quoted','双引号包裹字段',true)}{toggle('trimWhitespace','去除首尾空白及字段内换行')}
      {config.trimWhitespace === true && toggle('removeInnerWhitespace','同时删除字段内全部空白')}
    </>}
    {!config.pathsOnly && kind === 'json-source' && text('jsonPath','字段路径','留空读取根对象或数组，如 data.items')}
  </>;
}

function ScriptEditor({label,language,hint,rows,value,onChange}: {label:string;language:string;hint:string;rows:number;value:string;onChange:(value:string)=>void}) {
  const [expanded,setExpanded] = useState(false);
  const editorRef = useRef<import('monaco-editor').editor.IStandaloneCodeEditor | null>(null);
  const view = useRef<import('monaco-editor').editor.ICodeEditorViewState | null>(null);
  const options = useMemo(() => ({
    ariaLabel: label, minimap: { enabled: false }, wordWrap: 'on' as const, automaticLayout: true, scrollBeyondLastLine: false,
  }), [label]);
  const change = useEventCallback((next?: string) => onChange(next ?? ''));
  const toggle = () => {
    view.current = editorRef.current?.saveViewState() ?? null;
    editorRef.current = null;
    setExpanded(open => !open);
  };
  const insert = (text: string) => {
    const editor = editorRef.current;
    const range = editor?.getSelection();
    if (!editor || !range) { onChange(value + text); return; }
    editor.pushUndoStop();
    editor.executeEdits('date', [{ range, text, forceMoveMarkers: true }]);
    editor.pushUndoStop();
    editor.focus();
  };
  const editor = (height: string) => <div style={{ height }}>
    <Editor height="100%" language={language} value={value} onChange={change} options={options} onMount={instance => {
      editorRef.current = instance;
      if (view.current) { instance.restoreViewState(view.current); instance.focus(); }
    }} />
  </div>;
  const dates = <DateVariableButton label={label} onInsert={insert} />;
  return <div className="workflow-field">
    <div className="workflow-section-heading"><span title={hint}>{label}</span>
      <Space size={2}>{!expanded && dates}<Button size="small" type="text" icon={<FullscreenOutlined />} aria-label={`放大${label}编辑器`} title="放大编辑器" onClick={toggle} /></Space>
    </div>
    {expanded ? <Modal title={<div className="workflow-editor-modal-title">{label}{dates}</div>} open centered width="min(1200px, 94vw)" footer={null} onCancel={toggle}>
      {editor('65vh')}
    </Modal> : editor(`clamp(${Math.max(rows,12)*19}px, 38vh, 440px)`)}
  </div>;
}

function JsonConfigField({ label, value, onChange }: { label: string; value: unknown; onChange: (value: unknown) => void }) {
  const [draft, setDraft] = useState(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  const [invalid, setInvalid] = useState(false);
  return <label className="workflow-field"><span>{label}</span><Input.TextArea aria-label={label} aria-invalid={invalid} status={invalid ? 'error' : undefined} rows={7} value={draft} onChange={event => {
    setDraft(event.target.value);
    try { onChange(JSON.parse(event.target.value)); setInvalid(false); }
    catch { setInvalid(true); onChange(event.target.value); }
  }} />{invalid && <span role="alert">请输入有效 JSON</span>}</label>;
}

function PythonScriptPanel({ parentId, node, onChange, defaultPythonPath, textArea, variables }: { parentId?: string; node: CollectorNode; onChange: (patch: Record<string, unknown>) => void; defaultPythonPath: string; textArea: (key: string, label: string, placeholder: string, rows?: number, language?: string) => ReactNode; variables: { label: string; value: string }[] }) {
  const config = configOf(node);
  const { modal } = App.useApp();
  const chooseTemplate = (template: ReturnType<typeof pythonRows> | ReturnType<typeof pythonDownload>) => {
    const update = () => onChange({ config: template });
    if (config.script === emptyScript && inputs.length === 0 && outputs.length === 1
        && outputs[0].name === 'result' && outputs[0].type === 'Object') update();
    else modal.confirm({ title: '使用脚本模板？', content: '将替换当前脚本和输入输出变量。', okText: '替换', cancelText: '取消', centered: true, onOk: update });
  };
  const inputs = Array.isArray(config.inputs) ? config.inputs as { name: string; source?: string; type?: string }[] : [];
  const outputs = Array.isArray(config.outputs) ? config.outputs as { name: string; type?: string }[] : [{ name: 'result', type: 'Object' }];
  const updateList = (key: 'inputs' | 'outputs', value: unknown[]) => onChange({ config: { [key]: value } });
  const addInput = () => updateList('inputs', [...inputs, { name: `arg${inputs.length + 1}`, source: '', type: 'String' }]);
  const addOutput = () => updateList('outputs', [...outputs, { name: `result${outputs.length + 1}`, type: 'String' }]);
  return <>
    <div className="workflow-script-tools">
      <Tooltip title={defaultPythonPath || 'python'}><span className="workflow-runtime-path">{defaultPythonPath || 'python'}</span></Tooltip>
      <Dropdown trigger={['click']} menu={{
        items: [{key:'download', label:'网络下载 JSON'}, {key:'rows', label:'处理上游数据', disabled:!parentId}],
        onClick: ({key}) => chooseTemplate(key === 'rows' && parentId ? pythonRows(parentId) : pythonDownload()),
      }}><Button type="link" size="small">脚本模板</Button></Dropdown>
    </div>
    <label className="workflow-section-heading"><span>测试时跳过脚本</span><Switch size="small" checked={config.skipTest === true} onChange={skipTest => onChange({config:{skipTest}})} /></label>
    <div className="workflow-section-heading"><strong>输入变量</strong><Button type="link" size="small" icon={<PlusOutlined />} onClick={addInput}>添加</Button></div>
    {inputs.map((item, index) => <div className="workflow-variable-row" key={index}><Input aria-label={`输入变量 ${index + 1} 名称`} value={item.name} placeholder="变量名" onChange={event => updateList('inputs', inputs.map((current, i) => i === index ? { ...current, name: event.target.value } : current))} /><AutoComplete aria-label={`输入变量 ${index + 1} 值`} value={item.source} options={variables} placeholder="选择变量或输入 JSON 值" onChange={source => updateList('inputs', inputs.map((current, i) => i === index ? { ...current, source } : current))} /><Button aria-label={`删除输入变量 ${index + 1}`} type="text" danger onClick={() => updateList('inputs', inputs.filter((_, i) => i !== index))}>×</Button></div>)}
    {textArea('script', 'Python 脚本', '支持 main(**kwargs) 返回字典，也支持 emit 输出 rowBatch', 10, 'python')}
    <div className="workflow-section-heading"><strong>输出变量</strong><Button type="link" size="small" icon={<PlusOutlined />} onClick={addOutput}>添加</Button></div>
    {outputs.map((item, index) => <div className="workflow-variable-row" key={index}><Input aria-label={`输出变量 ${index + 1} 名称`} value={item.name} placeholder="输出名" onChange={event => updateList('outputs', outputs.map((current, i) => i === index ? { ...current, name: event.target.value } : current))} /><Select aria-label={`输出变量 ${index + 1} 类型`} value={item.type || 'String'} options={['String', 'Number', 'Boolean', 'Object', 'Array'].map(value => ({ value, label: value }))} onChange={type => updateList('outputs', outputs.map((current, i) => i === index ? { ...current, type } : current))} /><Button aria-label={`删除输出变量 ${index + 1}`} type="text" danger disabled={outputs.length === 1} onClick={() => updateList('outputs', outputs.filter((_, i) => i !== index))}>×</Button></div>)}
  </>;
}

function RuntimePanel() {
  const { notification } = App.useApp();
  const [items, setItems] = useState<{ id: string; path: string; version?: string; valid?: boolean }[]>([]);
  const [checking, setChecking] = useState('');
  useEffect(() => { void collector.runtimes().then(result => setItems(result.items || [])).catch(error => notification.error({ title: '读取 Python 环境失败', description: String(error) })); }, []);
  const verify = async (id: string) => {
    setChecking(id);
    try {
      const result = await collector.verifyRuntime(id);
      setItems(current => current.map(item => item.id === id ? { ...item, valid: true, version: result.version } : item));
      notification.success({ title: 'Python 环境验证通过' });
    } catch (error) {
      setItems(current => current.map(item => item.id === id ? { ...item, valid: false } : item));
      notification.error({ title: 'Python 环境不可用', description: String(error) });
    } finally { setChecking(''); }
  };
  return <Table size="small" rowKey="id" dataSource={items} pagination={false} columns={[{ title: '环境', dataIndex: 'path' }, { title: '版本', dataIndex: 'version' }, { title: '状态', dataIndex: 'valid', align: 'center', render: (value: boolean, item) => <Space><Tag>{value ? '已验证' : '未验证'}</Tag><Button size="small" loading={checking === item.id} disabled={Boolean(checking)} onClick={() => void verify(item.id)}>重新验证</Button></Space> }]} />;
}
