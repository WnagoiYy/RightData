import type { AgentWorkflowTest, CollectorEdge, CollectorNode, CollectorNodeKind } from '../../lib/collector';
import { hasWorkflowCycle } from '../../lib/workflow';
import { pythonDownload, pythonRows, sourceKinds } from '../data/workflow-edit';

export function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// Some compatible models fill every optional field, even for a single total.
// Keep nonempty values (including 0 and false) for native validation.
export function workflowTest(args: unknown): AgentWorkflowTest {
  const input = objectOf(args);
  if (!input) throw new Error('流程测试参数必须是对象');
  const request = { ...input };
  const check = objectOf(input.check);
  if (check) {
    const fields = { ...check };
    for (const key of ['nodeId', 'groupBy', 'sumFields', 'expectedGroups']) {
      const value = fields[key];
      if (value === null || (typeof value === 'string' && !value.trim())) delete fields[key];
    }
    request.check = fields;
  }
  if (request.datePreset === '') delete request.datePreset;
  return request as AgentWorkflowTest;
}

function writeFields(input: Record<string, unknown>) {
  if (input.writeConfig === undefined) return input;
  // The lookup tool returns writeConfig. Accept it either as config itself
  // or nested inside config, but never choose between conflicting targets.
  const { writeConfig, ...direct } = input;
  const nested = objectOf(writeConfig);
  if (!nested || nested.writeConfig !== undefined) throw new Error('请把写入字段直接放在 config 中');
  for (const key of Object.keys(nested)) {
    if (key in direct && direct[key] !== nested[key]) throw new Error(`写入参数 ${key} 冲突，请在 config 中只保留一个值`);
  }
  return { ...nested, ...direct };
}

// Only reuse a table lookup from this agent turn. An incomplete lookup
// cannot disambiguate a table, even when one connection has already replied.
export type WorkflowTarget = {
  id: string; name: string; datasetId: string; table: string;
  writeConfig: { datasetId: string; table: string };
};

export class WorkflowTargets {
  private readonly matches = new Map<string, Map<string, WorkflowTarget[]>>();
  constructor(readonly runId: string) {}

  lookup(table: string, connection: string) {
    const key = table.trim().toLowerCase();
    const scope = connection.trim();
    // Invalidate the earlier answers for the same table on every new lookup.
    const entries = this.matches.get(key) ?? new Map<string, WorkflowTarget[]>();
    this.matches.set(key, entries);
    if (scope) entries.delete('');
    else entries.clear();
    const pending: WorkflowTarget[] = [];
    entries.set(scope, pending);
    return (targets: WorkflowTarget[]) => {
      if (entries.get(scope) === pending) entries.set(scope, targets);
    };
  }

  bind(kind: unknown, config: Record<string, unknown>): Record<string, unknown> {
    const read = kind === 'system-source';
    if ((!read && kind !== 'write') || (read && (config.mode === 'sql' || config.connectionId))) return config;
    const table = String(config.table || config.targetTable || '').trim().toLowerCase();
    const matches = this.matches.get(table);
    if (!matches) return config;
    const connection = String(config.datasetName || config.targetConnection || config.connection || '').trim();
    const targets = (matches.get(connection) ?? matches.get('') ?? []).filter(target =>
      (!connection || target.name === connection || target.id === connection)
      && (!config.datasetId || target.datasetId === config.datasetId));
    if (targets.length !== 1) return config;
    const target = targets[0];
    const { targetConnection, targetTable, connection: _connection, ...fields } = config;
    return read ? { ...fields, connectionId: target.id, table: target.table }
      : { ...fields, ...target.writeConfig };
  }
}

function nodeConfig(kind: string, previous: unknown, input: unknown, fresh: boolean) {
  let fields = objectOf(input);
  if (input !== undefined && !fields) throw new Error('节点配置必须是对象');
  if (kind === 'source' && (fields?.databasePath || fields?.databaseType || fields?.path)) {
    throw new Error('source 只用于集市。本机 SQLite 或 DuckDB 请用 kind=sql，config 填 databasePath、databaseType 和 sql。');
  }
  if (kind === 'write' && fields) fields = writeFields(fields);
  if (kind === 'python' && fields?.url !== undefined) {
    const address = typeof fields.url === 'string' ? fields.url.trim() : '';
    if (!/^https?:\/\/[^\s/?#]/i.test(address) || !URL.canParse(address)) {
      throw new Error('下载地址必须为有效的 HTTP 或 HTTPS 地址');
    }
    const parsed = new URL(address);
    if (parsed.username || parsed.password) throw new Error('请勿在下载地址中填写账号或密码');
    if (fields.script || fields.inputs || fields.outputs) {
      throw new Error('网络下载请直接传 url、可选 jsonPath，自定义脚本请将地址作为 inputs 传入');
    }
    if (!fresh) throw new Error('修改已有下载地址请更新 inputs，保留原脚本');
    const { url, jsonPath, ...rest } = fields;
    if (jsonPath != null && typeof jsonPath !== 'string') throw new Error('JSON 字段路径必须是字符串');
    fields = { ...rest, ...pythonDownload(address, jsonPath?.trim()) };
  }
  const config = { ...objectOf(previous), ...fields };
  if (kind === 'source') return config.sql == null ? {} : { sql: config.sql };
  if (kind === 'system-source' && !fields?.mode) {
    if (fields?.sql && fields.table) throw new Error('系统数据源同时提供 SQL 和表名时须指定读取方式');
    if (fields?.sql) config.mode = 'sql';
    if (fields?.table) config.mode = 'table';
  }
  if (kind === 'write' || kind === 'excel-write') delete config.rows;
  if (kind === 'python') {
    delete config.runtimeId;
    if (fresh && typeof fields?.script === 'string' && fields.outputs === undefined
        && /\breturn\s*\{\s*["']rows["']\s*:/.test(fields.script)) {
      config.outputs = [{name: 'rows', type: 'Array'}];
    }
  }
  if (kind === 'write' && fields) {
    if (fields.mode && !['append', 'replace', 'period-replace', 'upsert'].includes(String(fields.mode))) {
      throw new Error('写入 mode 只能为 append、replace、period-replace 或 upsert');
    }
    if ((fields.periodField || fields.rollupCheck) && config.mode !== 'period-replace') {
      throw new Error('账期字段和写入合计核对只在 mode=period-replace 时生效。请明确写入模式。');
    }
  }
  if (kind === 'sql' && fields?.path) {
    if (typeof fields.path !== 'string' || (fields.databasePath && fields.path !== fields.databasePath)) {
      throw new Error('本机 SQL 节点请指定唯一的 databasePath');
    }
    config.databasePath = fields.path;
    delete config.path;
  }
  if (kind === 'report-analysis') config.applied = objectOf(previous)?.applied;
  return config;
}

export function workflowDraft(
  args: unknown,
  knownKinds: ReadonlySet<string>,
  oldNodes: CollectorNode[],
  makeNode: (kind: CollectorNodeKind, position: { x: number; y: number }) => CollectorNode,
  oldEdges: CollectorEdge[] = [],
) {
  const draft = objectOf(args);
  if (!draft || !Array.isArray(draft.nodes) || !draft.nodes.length || draft.nodes.length > 100
    || (draft.edges !== undefined && (!Array.isArray(draft.edges) || draft.edges.length > 250))) {
    throw new Error('流程草稿缺少有效的节点或连线');
  }
  let links: unknown[] = (draft.edges as unknown[] | undefined) ?? [];
  const previous = new Map(oldNodes.map(node => [node.id, node]));
  const nodeIds = new Set<string>();
  const nodes: CollectorNode[] = draft.nodes.map((entry: unknown, index: number) => {
    const node = objectOf(entry);
    if (!node || typeof node.id !== 'string' || !/^[\w-]{1,96}$/.test(node.id) || nodeIds.has(node.id)
      || typeof node.kind !== 'string' || !knownKinds.has(node.kind)) {
      throw new Error('流程包含无效或重复的节点');
    }
    nodeIds.add(node.id);
    const old = previous.get(node.id);
    if (node.kind === 'report-analysis' && old?.data.kind !== 'report-analysis') {
      throw new Error('新建报表分析节点请使用「保存为流程」');
    }
    const base = old?.data.kind === node.kind && old ? old : makeNode(node.kind as CollectorNodeKind, {
      x: 60 + (index % 4) * 310, y: 100 + Math.floor(index / 4) * 175,
    });
    const config = nodeConfig(node.kind, base.data.config, node.config, old?.data.kind !== node.kind);
    return {
      id: node.id, type: 'workflow', position: base.position,
      data: { ...base.data, label: typeof node.label === 'string' ? node.label.trim().slice(0, 100) || base.data.label : base.data.label, config },
    };
  });
  const name = typeof draft.name === 'string' ? draft.name.trim().slice(0, 100) : '';
  if (oldNodes.length && !links.length) {
    // A partial edit must not discard other branches or reconnect them in display order.
    if (nodes.some(node => !previous.has(node.id))) throw new Error('新增节点请提交完整的 nodes 和 edges，修改已有节点请沿用画布 ID');
    const updates = new Map(nodes.map(node => [node.id, node]));
    return { name, nodes: oldNodes.map(node => updates.get(node.id) ?? node), edges: oldEdges, updated: nodeIds };
  }
  if (!oldNodes.length) {
    const path = nodes.filter(node => node.data.kind !== 'comment');
    const ordered = !links.length || (links.length === path.length - 1 && links.every((link, i) =>
      objectOf(link)?.source === path[i].id && objectOf(link)?.target === path[i + 1].id));
    if (ordered && path.length) {
      if (!links.length && path.some(node => node.data.kind === 'merge-rows')) throw new Error('合并分支请显式提交完整 nodes 和 edges');
      for (const kind of ['start', 'end'] as const) {
        if (path.some(node => node.data.kind === kind)) continue;
        if (nodeIds.has(kind) || nodes.length >= 100) throw new Error('请为开始和结束节点预留 ID 和位置');
        const boundary = { ...makeNode(kind, { x: 0, y: 0 }), id: kind };
        nodeIds.add(kind);
        if (kind === 'start') { nodes.unshift(boundary); path.unshift(boundary); }
        else { nodes.push(boundary); path.push(boundary); }
      }
      links = path.slice(1).map((node, i) => ({ source: path[i].id, target: node.id }));
    }
  }
  const executable = new Set(nodes.filter(node => node.data.kind !== 'comment').map(node => node.id));
  const edgeIds = new Set<string>();
  const edges: CollectorEdge[] = links.map((entry: unknown) => {
    const edge = objectOf(entry);
    if (!edge || typeof edge.source !== 'string' || typeof edge.target !== 'string' || !nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      throw new Error('流程连线指向不存在的节点');
    }
    if (!executable.has(edge.source) || !executable.has(edge.target)) throw new Error('注释节点没有连接端口');
    // The canvas uses one unnamed handle in each direction.
    const id = JSON.stringify([edge.source, edge.target]);
    if (edgeIds.has(id)) throw new Error('流程包含重复连线');
    edgeIds.add(id);
    return { id, source: edge.source, target: edge.target };
  });
  if (hasWorkflowCycle(nodes, edges)) throw new Error('流程存在循环');
  const byId = new Map(nodes.map(node => [node.id, node]));
  for (const node of nodes) {
    if (node.data.kind !== 'python' || previous.get(node.id)?.data.kind === 'python') continue;
    const config = objectOf(node.data.config)!;
    if (config.inputs !== undefined || typeof config.script !== 'string'
      || !/^\s*def\s+main\s*\(\s*rows\s*(?::\s*[^,=)]+)?\s*\)/m.test(config.script)) continue;
    const parents = edges.filter(edge => edge.target === node.id);
    if (parents.length !== 1) continue;
    const parent = byId.get(parents[0].source);
    if (!parent || ![...sourceKinds, 'condition', 'merge-rows', 'report-analysis'].includes(String(parent.data.kind))) continue;
    if (parent.data.kind === 'python' && !Object.values(objectOf(parent.data.config)?.outputs ?? {})
      .some(item => objectOf(item)?.name === 'rows')) continue;
    config.inputs = pythonRows(parent.id).inputs;
  }
  return { name, nodes, edges, updated: nodeIds };
}
