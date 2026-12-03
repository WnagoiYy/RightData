import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { App, Button, Drawer, Input, InputNumber, Modal, Select, Space, Switch, Table, Tag, Tabs } from 'antd';
import {
  ApiOutlined,
  ArrowLeftOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  CloudServerOutlined,
  CloudUploadOutlined,
  CodeOutlined,
  CommentOutlined,
  DatabaseOutlined,
  FolderOpenOutlined,
  NodeIndexOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SaveOutlined,
  SettingOutlined,
  SwapOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { addEdge, useEdgesState, useNodesState, type Connection } from '@xyflow/react';
import Editor from '@monaco-editor/react';

import WorkflowCanvas, { WorkflowDeleteButton, type WorkflowCanvasProps, type WorkflowNode, type WorkflowNodeDefinition } from '../../components/workflow/WorkflowCanvas';
import { collector, type CollectorEdge, type CollectorFlow, type CollectorJob, type CollectorNode, type CollectorNodeKind } from '../../lib/collector';
import { hasWorkflowCycle } from '../../lib/workflow';
import type { Api } from '../../lib/api';
import '../../lib/monaco';
import './collector-workspace.css';

const nodeDefinitions: WorkflowNodeDefinition[] = [
  { type: 'start', label: '开始', category: '流程控制', description: '流程唯一入口，不可删除', accent: '#2f6df6', icon: <PlayCircleOutlined /> },
  { type: 'end', label: '结束', category: '流程控制', description: '流程唯一出口，不可删除', accent: '#1a9a76', icon: <CheckCircleOutlined /> },
  { type: 'source', label: '集市数据源', category: '输入与输出', description: '从 DACP、Python 或本地文件读取数据', accent: '#3c78d8', icon: <DatabaseOutlined /> },
  { type: 'write', label: '写入本地表', category: '输入与输出', description: '把处理后的数据写入已登记的数据集', accent: '#1a9a76', icon: <CloudServerOutlined /> },
  { type: 'upload', label: '上传服务端', category: '输入与输出', description: '将本次运行结果提交到服务端', accent: '#e39a2d', icon: <CloudUploadOutlined /> },
  { type: 'folder', label: '文件夹匹配', category: '输入与输出', description: '匹配本地目录中的文件并逐个读取', accent: '#6c79d8', icon: <FolderOpenOutlined /> },
  { type: 'incremental', label: '分页 / 增量', category: '数据处理', description: '按游标字段和分页大小增量读取', accent: '#0a9aab', icon: <SwapOutlined /> },
  { type: 'mapping', label: '字段映射', category: '数据处理', description: '把来源字段映射为目标字段', accent: '#2f9b81', icon: <NodeIndexOutlined /> },
  { type: 'transform', label: '清洗转换', category: '数据处理', description: '执行 Python 脚本清洗和转换行数据', accent: '#2f8de3', icon: <ApiOutlined /> },
  { type: 'dedupe', label: '去重', category: '数据处理', description: '按指定字段去除重复行', accent: '#6a83c9', icon: <ClearOutlined /> },
  { type: 'condition', label: '条件判断', category: '逻辑', description: '根据字段值选择后续分支', accent: '#18a0b8', icon: <BranchesOutlined /> },
  { type: 'python', label: 'Python 脚本', category: '脚本', description: '传入节点变量并执行 Python 代码', accent: '#527dd5', icon: <CodeOutlined /> },
  { type: 'python-env', label: 'Python 环境', category: '脚本', description: '为后续脚本节点指定 Python 运行环境', accent: '#6478c9', icon: <ToolOutlined /> },
  { type: 'comment', label: '注释', category: '流程控制', description: '在画布上记录流程说明', accent: '#e0a23d', icon: <CommentOutlined /> },
];

const dateVariables = [
  'taskid', 'taskdate', 'taskidyyyymm', 'month_id', 'taskid_yyyymm', 'yyyy', 'mm', 'dd', 'days', 'weeks', 'Monday', 'dwd', 'logpath', 'hh',
  'd_taskid', 'dtaskid', 'taskid_endday', 'ldtaskid', 'aftermonth_beginday', 'aftermonthbeginday', 'aftermonthyyyymm',
  'lastmonth_endday', 'lastmonthendday', 'last2month_endday', 'last2monthendday', 'last3month_endday', 'last3monthendday',
  'last4month_endday', 'last4monthendday', 'last5month_endday', 'last5monthendday', 'last6month_endday', 'last6monthendday',
  'last7month_endday', 'last7monthendday', 'last8month_endday', 'last8monthendday', 'last9month_endday', 'last9monthendday',
  'last10month_endday', 'last10monthendday', 'last11month_endday', 'last11monthendday', 'last12month_endday', 'last12monthendday',
  'pdtaskid', 'preday', 'pd_taskid', 'pdyyyymm', 'pdyyyy', 'p2dtaskid', 'p2d_taskid', 'p2dyyyymm', 'p3dtaskid', 'p4dtaskid',
  'p4d_taskid', 'p5dtaskid', 'p5d_taskid', 'p6dtaskid', 'p6d_taskid', 'p7dtaskid', 'p8dtaskid', 'p30d_taskid', 'ntaskday',
  'today', 'curday', 'mtaskday', 'permrateday', 'm_taskday', 'p_taskid', 'pmm', 'lastmonth_year', 'ptaskid', 'pptaskid',
  'ppptaskid', 'pppptaskid', 'last2month_beginday', 'last3month_beginday', 'first2month_year', 'first3month_year',
  'first6month_year', 'p2m_taskid', 'p2m_taskid_day', 'last3month_taskid', 'last5month', 'last6month_taskid', 'first6month_day',
  'p6month_day', 'nnntaskid', 'last6month_day', 'last6monthday', 'lytaskday', 'ytask_day', 'predrateday', 'lytask_day',
  'ly_taskday', 'ytask_mon', 'lytaskid', 'ly_taskmonth', 'pyyyy', 'l2ytaskday', 'ply_taskday', 'plytaskid', 'premonthday',
  'preyearday', 'q_taskid', 'q_taskidyyyymm', 'quarter_num', 'q_lastdate', 'xjd_firstday', 'lq_lastdate', 'lq_lastdate_ym',
  'lq_lastdate_y',
];

type DatasetOption = { id: string; name: string };
type FlowMeta = {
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
};

const definitionOf = (type?: string) => nodeDefinitions.find(item => item.type === type);
const labelOf = (type?: string) => definitionOf(type)?.label || type || '节点';
const emptyFlow = (): CollectorFlow => ({ flowVersion: 1, nodes: [], edges: [], writeMode: 'append', uploadPolicy: 'manual' });

function safeFlow(value: unknown): CollectorFlow {
  const flow = value as Partial<CollectorFlow> || {};
  return {
    ...emptyFlow(),
    ...flow,
    flowVersion: 1,
    nodes: Array.isArray(flow.nodes) ? flow.nodes.map(node => ({ ...node, type: 'workflow' })) : [],
    edges: Array.isArray(flow.edges) ? flow.edges : [],
  };
}

function configOf(node: CollectorNode) {
  return (node.data.config || {}) as Record<string, unknown>;
}

function valueOf(node: CollectorNode, key: string) {
  const value = configOf(node)[key];
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function summaryFor(kind: CollectorNodeKind, config: Record<string, unknown>) {
  const text = (key: string, fallback: string) => typeof config[key] === 'string' && config[key] ? String(config[key]) : fallback;
  switch (kind) {
    case 'start': return '流程入口';
    case 'end': return '流程出口';
    case 'source': return text('adapter', 'DACP SQL / 待配置');
    case 'folder': return `${text('directory', '本地目录')} · ${text('pattern', '*.csv')}`;
    case 'python': return text('runtimeId', '系统默认 Python 环境');
    case 'python-env': return text('runtimeId', '系统默认 Python 环境');
    case 'comment': return text('text', '双击节点编辑说明');
    case 'incremental': return `${text('cursorField', 'updated_at')} · 每页 ${text('pageSize', '100')} 行`;
    case 'mapping': return text('rules', '尚未设置字段映射');
    case 'transform': return 'Python 清洗逻辑';
    case 'condition': return `${text('field', '字段')} ${text('op', 'exists')} ${text('value', '')}`.trim();
    case 'dedupe': return text('keys', '尚未设置去重字段');
    case 'write': return `${text('table', '目标表未选择')} · ${text('mode', 'append')}`;
    case 'upload': return text('policy', '手动上传');
    default: return definitionOf(kind)?.description || '未配置';
  }
}

function makeNode(kind: CollectorNodeKind, position: { x: number; y: number }): CollectorNode {
  return {
    id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: 'workflow',
    position,
    data: { kind, label: labelOf(kind), summary: summaryFor(kind, {}), config: {} },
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

function nodeIsProtected(node: CollectorNode) {
  return node.data.kind === 'start' || node.data.kind === 'end';
}

function flowPathCheck(nodes: CollectorNode[], edges: CollectorEdge[]) {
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
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      (graph.get(id) || []).forEach(item => queue.push(item));
    }
  };
  visit(start.id, next, fromStart);
  visit(end.id, prev, toEnd);
  if (!fromStart.has(end.id)) return '流程必须从开始节点连接到结束节点';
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
  name: '',
  source: '',
  table: '',
  enabled: true,
  writeMode: 'append',
  uploadPolicy: 'manual',
  scheduleEnabled: false,
};

export default function CollectorWorkspace({ permissions, api }: { permissions: string[]; api: Api }) {
  const { notification, message } = App.useApp();
  const [jobs, setJobs] = useState<CollectorJob[]>([]);
  const [selected, setSelected] = useState<CollectorJob>();
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [meta, setMeta] = useState<FlowMeta>(initialMeta);
  const [nodes, setNodes, onNodesChange] = useNodesState<CollectorNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<CollectorEdge>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [preview, setPreview] = useState<Record<string, unknown>[]>([]);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]);
  const [tables, setTables] = useState<Record<string, string[]>>({});
  const [defaultPythonPath, setDefaultPythonPath] = useState('');
  const canWrite = permissions.includes('*') || permissions.includes('data.write');

  const load = async () => {
    try {
      setJobs((await collector.jobs()).items || []);
    } catch (error) {
      message.error(String(error));
    }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => { void collector.pythonSettings().then(value => setDefaultPythonPath(value.defaultPath || '')).catch(() => {}); }, []);
  useEffect(() => {
    void api.request<{ datasets: DatasetOption[] }>('/api/v1/datasets').then(result => setDatasets(result.datasets || [])).catch(() => {});
  }, [api]);

  const loadTables = async (datasetId: string) => {
    if (!datasetId || tables[datasetId]) return;
    try {
      const result = await api.request<{ tables: string[] }>(`/api/v1/datasets/${encodeURIComponent(datasetId)}/tables`);
      setTables(current => ({ ...current, [datasetId]: result.tables || [] }));
    } catch (error) {
      message.error(String(error));
    }
  };

  const flow = useMemo<CollectorFlow>(() => ({ ...emptyFlow(), ...(selected?.flow || {}), nodes, edges }), [nodes, edges, selected]);

  const open = (job?: CollectorJob) => {
    const next = ensureFlowBoundaries(safeFlow(job?.flow));
    setSelected(job);
    setNodes(next.nodes);
    setEdges(next.edges);
    setSelectedNodeId(next.nodes[0]?.id);
    setPreview([]);
    setMeta({
      ...initialMeta,
      name: job?.name || '未命名流程',
      source: job?.source || '',
      table: job?.table || '',
      enabled: job?.enabled ?? true,
      writeMode: next.writeMode,
      uploadPolicy: next.uploadPolicy,
      scheduleEnabled: next.schedule?.enabled ?? false,
      scheduleInterval: next.schedule?.intervalSeconds ? Math.round(next.schedule.intervalSeconds / 60) : undefined,
      scheduleDailyAt: next.schedule?.dailyAt,
      scheduleExpression: next.schedule?.expression,
    });
    setEditing(true);
  };

  const closeEditor = () => {
    setEditing(false);
    setSelectedNodeId(undefined);
  };

  const addNode = (type: string) => {
    const index = nodes.length;
    const node = makeNode(type as CollectorNodeKind, { x: 86 + (index % 3) * 300, y: 145 + Math.floor(index / 3) * 145 });
    if (type === 'python' || type === 'python-env') node.data.config = { runtimeId: defaultPythonPath };
    setNodes(current => [...current, node]);
    setSelectedNodeId(node.id);
  };

  const organizeNodes = () => {
    const depths = new Map<string, number>();
    const queue = [nodes.find(node => node.data.kind === 'start')?.id].filter(Boolean) as string[];
    while (queue.length) {
      const id = queue.shift()!;
      const depth = depths.get(id) || 0;
      edges.filter(edge => edge.source === id).forEach(edge => {
        const nextDepth = Math.max(depths.get(edge.target) || 0, depth + 1);
        if (nextDepth !== depths.get(edge.target)) { depths.set(edge.target, nextDepth); queue.push(edge.target); }
      });
    }
    setNodes(current => current.map(node => ({ ...node, position: { x: 70 + (depths.get(node.id) || 0) * 270, y: 160 + (node.data.kind === 'comment' ? 280 : 0) } })));
  };

  const updateNode = (patch: Record<string, unknown>) => {
    if (!selectedNodeId) return;
    setNodes(current => current.map(node => {
      if (node.id !== selectedNodeId) return node;
      const kind = node.data.kind as CollectorNodeKind;
      const config = { ...configOf(node), ...(patch.config as Record<string, unknown> || {}) };
      return { ...node, data: { ...node.data, ...patch, config, summary: summaryFor(kind, config) } };
    }));
  };

  const deleteNodes = (deleted: CollectorNode[]) => {
    const ids = new Set(deleted.filter(node => !nodeIsProtected(node)).map(node => node.id));
    if (!ids.size) return void message.warning('开始和结束节点不可删除');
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
    if (targetNode?.data.kind === 'start') return void message.warning('开始节点不能接收输入');
    if (edges.some(edge => edge.target === connection.target)) return void message.warning('目标节点只能有一个输入');
    const next = addEdge(connection, edges) as CollectorEdge[];
    if (hasWorkflowCycle(nodes, next)) return void message.warning('不能创建循环流程');
    setEdges(next);
  };

  const updateMeta = (patch: Partial<FlowMeta>) => setMeta(current => ({ ...current, ...patch }));

  const save = async () => {
    if (!meta.name.trim()) return void message.warning('请填写流程名称');
    if (!nodes.length) return void message.warning('请至少添加一个流程节点');
    if (hasWorkflowCycle(nodes, edges)) return void message.warning('流程存在循环，请先修正连接');
    const pathError = flowPathCheck(nodes, edges);
    if (pathError) return void message.warning(pathError);
    const source = nodes.find(node => node.data.kind === 'source');
    const write = nodes.find(node => node.data.kind === 'write');
    if (!source) return void message.warning('流程需要数据源节点');
    if (!write) return void message.warning('流程需要写入本地表节点');
    const sourceConfig = configOf(source);
    const writeConfig = configOf(write);
    if (sourceConfig.adapter !== 'python' && sourceConfig.adapter !== 'folder' && (!sourceConfig.dsName || !sourceConfig.dsSchema || !sourceConfig.sql)) return void message.warning('DACP 数据源需要填写数据源、模式和 SQL');
    if (sourceConfig.adapter === 'folder' && !nodes.some(node => node.data.kind === 'folder')) return void message.warning('文件夹采集需要添加文件夹匹配节点');
    if (!writeConfig.datasetId || !writeConfig.table) return void message.warning('写入节点需要填写目标数据集和目标表');
    const schedule = meta.scheduleEnabled
      ? { enabled: true, intervalSeconds: meta.scheduleInterval ? Number(meta.scheduleInterval) * 60 : undefined, dailyAt: meta.scheduleDailyAt || undefined, expression: meta.scheduleExpression || undefined }
      : { enabled: false };
    const target = { datasetId: String(writeConfig.datasetId), table: String(writeConfig.table) };
    setSaving(true);
    try {
      await collector.save({
        id: selected?.id,
        name: meta.name.trim(),
        source: meta.source,
        table: meta.table,
        enabled: meta.enabled,
        flow: { ...flow, target, writeMode: meta.writeMode, uploadPolicy: meta.uploadPolicy, schedule },
      });
      notification.success({ title: '流程已保存', placement: 'bottomRight' });
      closeEditor();
      await load();
    } catch (error) {
      notification.error({ title: '保存失败', description: String(error), placement: 'bottomRight' });
    } finally {
      setSaving(false);
    }
  };

  const run = async (id: string) => {
    try {
      await collector.run(id);
      notification.success({ title: '流程已开始运行', placement: 'bottomRight' });
    } catch (error) {
      notification.error({ title: '启动失败', description: String(error), placement: 'bottomRight' });
    }
  };

  const previewFlow = async () => {
    if (!nodes.length) return void message.warning('请先添加节点');
    try {
      setPreview((await collector.preview(flow)).rows || []);
      notification.success({ title: '预览已更新', placement: 'bottomRight' });
    } catch (error) {
      notification.error({ title: '预览失败', description: String(error), placement: 'bottomRight' });
    }
  };

  if (editing) {
    return (
      <div className="workflow-editor-shell">
        <header className="workflow-editor-header">
          <div className="workflow-editor-title">
            <Button type="text" icon={<ArrowLeftOutlined />} onClick={closeEditor}>返回流程列表</Button>
            <span className="workflow-editor-divider" />
            <Input className="workflow-name-input" bordered={false} value={meta.name} onChange={event => updateMeta({ name: event.target.value })} aria-label="流程名称" />
            <Tag color="blue">草稿</Tag>
            <span className="workflow-editor-count">{nodes.length} 个节点</span>
          </div>
          <div className="workflow-editor-actions">
            <span className="workflow-enabled-control"><span>启用</span><Switch size="small" checked={meta.enabled} onChange={enabled => updateMeta({ enabled })} /></span>
            <Button icon={<SettingOutlined />} onClick={() => setRuntimeOpen(true)}>Python 环境</Button>
            <Button icon={<PlayCircleOutlined />} onClick={() => void previewFlow()}>预览</Button>
            <Button type="primary" aria-label="保存流程" icon={<SaveOutlined />} loading={saving} disabled={!canWrite} onClick={() => void save()}>保存流程</Button>
          </div>
        </header>
        <div className="workflow-editor-body">
          <WorkflowCanvas
            nodes={nodes as unknown as WorkflowNode[]}
            edges={edges}
            definitions={nodeDefinitions}
            selectedNodeId={selectedNodeId}
            onNodesChange={onNodesChange as unknown as WorkflowCanvasProps['onNodesChange']}
            onEdgesChange={onEdgesChange as unknown as WorkflowCanvasProps['onEdgesChange']}
            onConnect={connect}
            onSelectNode={node => {
              setSelectedNodeId(node?.id);
              if (node?.data.kind === 'write') void loadTables(valueOf(node as CollectorNode, 'datasetId'));
            }}
            onDeleteNodes={deleted => deleteNodes(deleted as unknown as CollectorNode[])}
            onAddNode={addNode}
            onOrganize={organizeNodes}
            isNodeDeletable={node => !nodeIsProtected(node as CollectorNode)}
            isValidConnection={connection => Boolean(connection.source && connection.target && connection.source !== connection.target && !edges.some(edge => edge.source === connection.source && edge.target === connection.target) && !edges.some(edge => edge.target === connection.target))}
            renderProperties={node => (
              <NodeProperties
                node={node as CollectorNode}
                onChange={updateNode}
                onPreview={previewFlow}
                preview={preview}
                datasets={datasets}
                tables={tables[valueOf(node as CollectorNode, 'datasetId')] || []}
                onDatasetChange={loadTables}
                defaultPythonPath={defaultPythonPath}
                onDelete={() => deleteNodes([node as CollectorNode])}
              />
            )}
            renderEmptyProperties={<FlowSettingsPanel meta={meta} onChange={updateMeta} />}
            canWrite={canWrite}
          />
        </div>
        <Drawer title="Python 环境" open={runtimeOpen} onClose={() => setRuntimeOpen(false)}><RuntimePanel /></Drawer>
      </div>
    );
  }

  return (
    <div className="workspace-stack collector-list-workspace">
      <div className="toolbar">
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
          { title: '集市数据源', dataIndex: 'source' },
          { title: '目标表', dataIndex: 'table' },
          { title: '最近状态', dataIndex: 'status', align: 'center', render: (value: string) => <Tag>{value || '未运行'}</Tag> },
          { title: '下次执行', dataIndex: 'nextRunAt', align: 'center' },
          { title: '启用', dataIndex: 'enabled', align: 'center', render: (value: boolean) => <Switch checked={value} size="small" disabled /> },
          { title: '操作', align: 'center', render: (_, job: CollectorJob) => <Space><Button type="link" size="small" onClick={() => open(job)}>编辑</Button><Button type="link" size="small" icon={<PlayCircleOutlined />} disabled={!canWrite} onClick={() => void run(job.id)}>运行</Button></Space> },
        ]}
      />
      <Drawer title="Python 环境" open={runtimeOpen} onClose={() => setRuntimeOpen(false)}><RuntimePanel /></Drawer>
    </div>
  );
}

function FlowSettingsPanel({ meta, onChange }: { meta: FlowMeta; onChange: (patch: Partial<FlowMeta>) => void }) {
  return (
    <div className="workflow-settings-panel">
      <div className="workflow-properties-note">流程的运行方式、数据归属和调度设置</div>
      <label className="workflow-field"><span>流程名称</span><Input value={meta.name} onChange={event => onChange({ name: event.target.value })} /></label>
      <label className="workflow-field"><span>数据来源标识</span><Input value={meta.source} placeholder="例如：营销数据仓" onChange={event => onChange({ source: event.target.value })} /></label>
      <div className="workflow-field-grid">
        <label className="workflow-field"><span>写入模式</span><Select value={meta.writeMode} options={[{ value: 'append', label: '追加' }, { value: 'replace', label: '替换' }, { value: 'upsert', label: '更新' }]} onChange={writeMode => onChange({ writeMode })} /></label>
        <label className="workflow-field"><span>上传策略</span><Select value={meta.uploadPolicy} options={[{ value: 'manual', label: '手动' }, { value: 'enabled', label: '自动' }]} onChange={uploadPolicy => onChange({ uploadPolicy })} /></label>
      </div>
      <div className="workflow-section-heading"><strong>调度</strong><Switch size="small" checked={meta.scheduleEnabled} onChange={scheduleEnabled => onChange({ scheduleEnabled })} /></div>
      {meta.scheduleEnabled && <CronScheduleEditor meta={meta} onChange={onChange} />}
      <div className="workflow-settings-tip"><SettingOutlined /> 目标数据集和目标表在“写入本地表”节点中配置</div>
    </div>
  );
}

function CronScheduleEditor({ meta, onChange }: { meta: FlowMeta; onChange: (patch: Partial<FlowMeta>) => void }) {
  const expression = meta.scheduleExpression || (meta.scheduleDailyAt ? `${meta.scheduleDailyAt.split(':')[1] || '0'} ${meta.scheduleDailyAt.split(':')[0] || '0'} * * *` : `*/${meta.scheduleInterval || 5} * * * *`);
  const inferred = expression.startsWith('*/') ? 'minute' : expression.startsWith('0 */') ? 'hour' : expression.match(/^\d+ \d+ \* \* \*$/) ? 'day' : expression.match(/^\d+ \d+ \d+ \* \*$/) ? 'month' : 'custom';
  const [mode, setMode] = useState(inferred);
  const [minuteStep, setMinuteStep] = useState(Number(expression.match(/^\*\/(\d+)/)?.[1] || 5));
  const [hourStep, setHourStep] = useState(Number(expression.match(/^0 \*\/(\d+)/)?.[1] || 1));
  const [dayTime, setDayTime] = useState(meta.scheduleDailyAt || '02:00');
  const [monthDay, setMonthDay] = useState(1);
  const [custom, setCustom] = useState(meta.scheduleExpression || expression);
  const updateMode = (nextMode: string) => {
    setMode(nextMode);
    if (nextMode === 'minute') onChange({ scheduleInterval: minuteStep, scheduleDailyAt: undefined, scheduleExpression: `*/${minuteStep} * * * *` });
    if (nextMode === 'hour') onChange({ scheduleInterval: undefined, scheduleDailyAt: undefined, scheduleExpression: `0 */${hourStep} * * *` });
    if (nextMode === 'day') onChange({ scheduleInterval: undefined, scheduleDailyAt: dayTime, scheduleExpression: `${dayTime.split(':')[1]} ${dayTime.split(':')[0]} * * *` });
    if (nextMode === 'month') onChange({ scheduleInterval: undefined, scheduleDailyAt: undefined, scheduleExpression: `${dayTime.split(':')[1]} ${dayTime.split(':')[0]} ${monthDay} * *` });
    if (nextMode === 'custom') onChange({ scheduleInterval: undefined, scheduleDailyAt: undefined, scheduleExpression: custom });
  };
  return <div className="cron-editor">
    <Tabs size="small" activeKey={mode} onChange={updateMode} items={[{ key: 'minute', label: '分钟' }, { key: 'hour', label: '小时' }, { key: 'day', label: '日' }, { key: 'month', label: '月' }, { key: 'custom', label: '自定义' }]} />
    {mode === 'minute' && <label className="workflow-field"><span>每隔几分钟</span><InputNumber min={1} max={59} value={minuteStep} onChange={value => { const next = value || 1; setMinuteStep(next); onChange({ scheduleInterval: next, scheduleExpression: `*/${next} * * * *` }); }} /></label>}
    {mode === 'hour' && <label className="workflow-field"><span>每隔几小时</span><InputNumber min={1} max={23} value={hourStep} onChange={value => { const next = value || 1; setHourStep(next); onChange({ scheduleExpression: `0 */${next} * * *` }); }} /></label>}
    {mode === 'day' && <label className="workflow-field"><span>每天执行时间</span><Input type="time" value={dayTime} onChange={event => { setDayTime(event.target.value); onChange({ scheduleDailyAt: event.target.value, scheduleExpression: `${event.target.value.split(':')[1]} ${event.target.value.split(':')[0]} * * *` }); }} /></label>}
    {mode === 'month' && <div className="workflow-field-grid"><label className="workflow-field"><span>每月第几天</span><InputNumber min={1} max={31} value={monthDay} onChange={value => { const next = value || 1; setMonthDay(next); onChange({ scheduleExpression: `${dayTime.split(':')[1]} ${dayTime.split(':')[0]} ${next} * *` }); }} /></label><label className="workflow-field"><span>执行时间</span><Input type="time" value={dayTime} onChange={event => { setDayTime(event.target.value); onChange({ scheduleExpression: `${event.target.value.split(':')[1]} ${event.target.value.split(':')[0]} ${monthDay} * *` }); }} /></label></div>}
    {mode === 'custom' && <label className="workflow-field"><span>Cron 表达式</span><Input value={custom} placeholder="分 时 日 月 周，例如 */5 * * * *" onChange={event => { setCustom(event.target.value); onChange({ scheduleExpression: event.target.value }); }} /></label>}
    <div className="cron-expression-preview">当前表达式：{expression} · 按北京时间每分钟检查</div>
  </div>;
}

function NodeProperties({ node, onChange, onPreview, preview, datasets, tables, onDatasetChange, defaultPythonPath, onDelete }: { node: CollectorNode; onChange: (patch: Record<string, unknown>) => void; onPreview: () => void; preview: Record<string, unknown>[]; datasets: DatasetOption[]; tables: string[]; onDatasetChange: (datasetId: string) => Promise<void>; defaultPythonPath: string; onDelete: () => void }) {
  const kind = node.data.kind as CollectorNodeKind;
  const definition = definitionOf(kind);
  const field = (key: string, label: string, placeholder?: string) => <label className="workflow-field"><span>{label}</span><Input value={valueOf(node, key)} placeholder={placeholder} onChange={event => onChange({ config: { [key]: event.target.value } })} /></label>;
  const textArea = (key: string, label: string, placeholder: string, rows = 8, language = 'sql') => <label className="workflow-field"><span>{label}</span><Editor height={`${rows * 19}px`} language={language} theme="vs" value={valueOf(node, key)} onChange={value => onChange({ config: { [key]: value || '' } })} options={{ minimap: { enabled: false }, wordWrap: 'on', lineNumbers: 'on', automaticLayout: true, padding: { top: 8 }, scrollbar: { verticalScrollbarSize: 6 } }} /><small>{placeholder}</small></label>;

  return (
    <div className="workflow-node-properties">
      <div className="workflow-properties-intro"><span className="workflow-properties-intro-icon" style={{ background: definition?.accent }}>{definition?.icon}</span><div><strong>{definition?.label || labelOf(kind)}</strong><span>{definition?.description}</span></div></div>
      <div className="workflow-property-actions"><Button type="text" size="small" icon={<PlayCircleOutlined />} onClick={onPreview}>预览流程</Button><WorkflowDeleteButton disabled={nodeIsProtected(node)} onClick={onDelete} /></div>
      {kind === 'source' && <>
        <label className="workflow-field"><span>采集适配器</span><Select value={valueOf(node, 'adapter') || 'dacp-sql'} options={[{ value: 'dacp-sql', label: 'DACP SQL' }, { value: 'python', label: 'Python' }, { value: 'folder', label: '本地文件夹' }]} onChange={adapter => onChange({ config: { adapter } })} /></label>
        {field('credentialId', '凭据引用', '只填写已登记的 credentialId')}
        {field('dsName', '集市数据源名称', '数据源名称')}
        {field('dsSchema', 'DACP 模式', '模式名称')}
        <div className="workflow-field-grid">{field('env', '环境', 'prod')}{field('runEnv', '运行环境', 'METADBS')}</div>
        <div className="workflow-field-grid">{field('teamName', '团队名', 'GROUP_MKT_999')}{field('queueName', '队列名', '可选')}</div>
        <label className="workflow-field"><span>选择日期</span><Input type="date" value={valueOf(node, 'date')} onChange={event => onChange({ config: { date: event.target.value } })} /></label>
        <label className="workflow-field"><span>日期变量</span><Select showSearch optionFilterProp="label" value={valueOf(node, 'dateVariable') || undefined} placeholder="未填日期时生效" allowClear options={dateVariables.map(value => ({ value, label: value }))} onChange={dateVariable => onChange({ config: { dateVariable: dateVariable || '' } })} /></label>
        {textArea('sql', 'SQL 脚本', '支持 ${taskdate}、${taskid}、${pdtaskid} 等日期变量', 9)}
      </>}
      {kind === 'folder' && <>{field('directory', '本地目录', '例如 C:/data/inbound')}{field('pattern', '文件匹配规则', '*.csv 或 *.json')}</>}
      {kind === 'python' && <PythonScriptPanel node={node} onChange={onChange} defaultPythonPath={defaultPythonPath} textArea={textArea} />}
      {kind === 'python-env' && <label className="workflow-field"><span>Python 环境</span><Input value={valueOf(node, 'runtimeId')} placeholder={defaultPythonPath || '系统默认 Python 环境'} onChange={event => onChange({ config: { runtimeId: event.target.value } })} /><small>留空时使用系统配置中的默认环境：{defaultPythonPath || '未设置'}</small></label>}
      {kind === 'comment' && textArea('text', '注释内容', '记录节点用途、负责人或注意事项', 5, 'markdown')}
      {kind === 'transform' && <>{field('runtimeId', 'Python 环境引用', 'python3.12.exe 或绝对路径')}{textArea('code', '清洗转换代码', '从 manifest["options"]["inputRows"] 读取并 emit rowBatch', 11, 'python')}</>}
      {kind === 'incremental' && <>{field('cursorField', '游标字段', 'updated_at')}{field('pageSize', '分页大小', '100')}</>}
      {kind === 'mapping' && textArea('rules', '字段映射 JSON', '{"源字段":"目标字段"}', 6, 'json')}
      {kind === 'condition' && <>{field('field', '判断字段', 'amount')}<label className="workflow-field"><span>运算符</span><Select value={valueOf(node, 'op') || 'exists'} options={[{ value: 'exists', label: '有值' }, { value: 'eq', label: '等于' }, { value: 'neq', label: '不等于' }, { value: 'contains', label: '包含' }, { value: 'gt', label: '大于' }, { value: 'gte', label: '大于等于' }, { value: 'lt', label: '小于' }, { value: 'lte', label: '小于等于' }]} onChange={op => onChange({ config: { op } })} /></label>{field('value', '比较值')}</>}
      {kind === 'dedupe' && field('keys', '去重字段', 'id,updated_at')}
      {kind === 'write' && <>
        <label className="workflow-field"><span>目标数据集</span><Select showSearch optionFilterProp="label" value={valueOf(node, 'datasetId') || undefined} placeholder="选择数据集" options={datasets.map(item => ({ value: item.id, label: item.name }))} onChange={datasetId => { onChange({ config: { datasetId, table: '' } }); void onDatasetChange(datasetId); }} /></label>
        <label className="workflow-field"><span>目标表</span><Select showSearch optionFilterProp="label" value={valueOf(node, 'table') || undefined} placeholder="选择目标表" options={tables.map(value => ({ value, label: value }))} onChange={table => onChange({ config: { table } })} /></label>
        <label className="workflow-field"><span>写入模式</span><Select value={valueOf(node, 'mode') || 'append'} options={[{ value: 'append', label: '追加写入' }, { value: 'replace', label: '替换写入' }, { value: 'upsert', label: '更新写入' }]} onChange={mode => onChange({ config: { mode } })} /></label>
      </>}
      {kind === 'upload' && <label className="workflow-field"><span>上传策略</span><Select value={valueOf(node, 'policy') || 'manual'} options={[{ value: 'manual', label: '手动上传' }, { value: 'enabled', label: '允许自动上传' }]} onChange={policy => onChange({ config: { policy } })} /></label>}
      {preview.length > 0 && <div className="workflow-preview"><div className="workflow-section-heading"><strong>预览结果</strong><span>{preview.length} 行</span></div><Table size="small" pagination={{ pageSize: 4, size: 'small' }} scroll={{ x: 600, y: 210 }} dataSource={preview.map((row, index) => ({ ...row, key: index }))} columns={Object.keys(preview[0]).map(key => ({ title: key, dataIndex: key, ellipsis: true }))} /></div>}
    </div>
  );
}

function PythonScriptPanel({ node, onChange, defaultPythonPath, textArea }: { node: CollectorNode; onChange: (patch: Record<string, unknown>) => void; defaultPythonPath: string; textArea: (key: string, label: string, placeholder: string, rows?: number, language?: string) => ReactNode }) {
  const config = configOf(node);
  const inputs = Array.isArray(config.inputs) ? config.inputs as { name: string; source?: string; type?: string }[] : [];
  const outputs = Array.isArray(config.outputs) ? config.outputs as { name: string; type?: string }[] : [{ name: 'result', type: 'String' }];
  const updateList = (key: 'inputs' | 'outputs', value: unknown[]) => onChange({ config: { [key]: value } });
  const addInput = () => updateList('inputs', [...inputs, { name: `arg${inputs.length + 1}`, source: '', type: 'String' }]);
  const addOutput = () => updateList('outputs', [...outputs, { name: `result${outputs.length + 1}`, type: 'String' }]);
  const script = valueOf(node, 'script') || 'def main(**kwargs):\n    return {"result": kwargs}\n';
  const [expanded, setExpanded] = useState(false);
  return <>
    <label className="workflow-field"><span>Python 环境</span><Input value={valueOf(node, 'runtimeId')} placeholder={defaultPythonPath || '系统默认 Python 环境'} onChange={event => onChange({ config: { runtimeId: event.target.value } })} /><small>留空使用系统默认：{defaultPythonPath || '未配置'}</small></label>
    <div className="workflow-section-heading"><strong>输入变量</strong><Button type="link" size="small" icon={<PlusOutlined />} onClick={addInput}>添加</Button></div>
    {inputs.map((item, index) => <div className="workflow-variable-row" key={`${item.name}-${index}`}><Input value={item.name} placeholder="变量名" onChange={event => updateList('inputs', inputs.map((current, i) => i === index ? { ...current, name: event.target.value } : current))} /><Input value={item.source} placeholder="引用上游输出，例如 {{source.rows}}" onChange={event => updateList('inputs', inputs.map((current, i) => i === index ? { ...current, source: event.target.value } : current))} /><Button type="text" danger onClick={() => updateList('inputs', inputs.filter((_, i) => i !== index))}>×</Button></div>)}
    <div className="workflow-section-heading"><strong>代码</strong><span>主函数返回值会映射为输出变量</span></div>
    {textArea('script', 'Python 脚本', '支持 main(**kwargs) 返回字典，也支持 emit 输出 rowBatch', 10, 'python')}
    <div className="workflow-section-heading"><strong>输出变量</strong><Button type="link" size="small" icon={<PlusOutlined />} onClick={addOutput}>添加</Button></div>
    {outputs.map((item, index) => <div className="workflow-variable-row" key={`${item.name}-${index}`}><Input value={item.name} placeholder="输出名" onChange={event => updateList('outputs', outputs.map((current, i) => i === index ? { ...current, name: event.target.value } : current))} /><Select value={item.type || 'String'} options={['String', 'Number', 'Boolean', 'Object', 'Array'].map(value => ({ value, label: value }))} onChange={type => updateList('outputs', outputs.map((current, i) => i === index ? { ...current, type } : current))} /><Button type="text" danger disabled={outputs.length === 1} onClick={() => updateList('outputs', outputs.filter((_, i) => i !== index))}>×</Button></div>)}
    <div className="workflow-script-expand"><Button block icon={<CodeOutlined />} onClick={() => setExpanded(true)}>放大脚本编辑器</Button></div>
    <Modal title="Python 脚本" open={expanded} width={980} footer={null} onCancel={() => setExpanded(false)} destroyOnClose><Editor height="64vh" language="python" theme="vs" value={script} onChange={value => onChange({ config: { script: value || '' } })} options={{ minimap: { enabled: false }, automaticLayout: true, wordWrap: 'on', padding: { top: 12 } }} /></Modal>
  </>;
}

function RuntimePanel() {
  const [items, setItems] = useState<{ id: string; path: string; version?: string; valid?: boolean }[]>([]);
  useEffect(() => { void collector.runtimes().then(result => setItems(result.items || [])).catch(() => {}); }, []);
  return <Table size="small" rowKey="id" dataSource={items} pagination={false} columns={[{ title: '环境', dataIndex: 'path' }, { title: '版本', dataIndex: 'version' }, { title: '状态', dataIndex: 'valid', align: 'center', render: (value: boolean, item) => <Space><Tag>{value ? '已验证' : '未验证'}</Tag><Button size="small" onClick={() => void collector.verifyRuntime(item.id)}>重新验证</Button></Space> }]} />;
}
