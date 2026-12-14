import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowDraft, WorkflowTargets } from '../../client/src/features/agent/workflow-draft';
import { isStarterFlow, pythonDownload, pythonRows, suggestedSlot } from '../../client/src/features/data/workflow-edit';
import type { CollectorNode, CollectorNodeKind } from '../../client/src/lib/collector';
import { nextCronRuns, validCron } from '../../client/src/components/workflow/CronEditor';
import { hasWorkflowCycle, organizeWorkflow, upstreamNodeIds } from '../../client/src/lib/workflow';

test('Cron 按北京时间预测工作日，周末跳过', () => {
  const dates = nextCronRuns('15 9 * * 1-5', Date.parse('2026-12-11T09:15:00+08:00'));
  assert.equal(dates.length, 5);
  assert.equal(new Date(dates[0]).toISOString(), '2026-12-14T01:15:00.000Z');
  assert.equal(new Date(dates[4]).toISOString(), '2026-12-18T01:15:00.000Z');
});
test('Cron 支持星期日别名并拒绝非法范围', () => {
  const now = Date.parse('2026-12-12T00:00:00+08:00');
  assert.deepEqual(nextCronRuns('0 9 * * 0', now), nextCronRuns('0 9 * * 7', now));
  assert.equal(validCron('*/0 * * * *'), false);
  assert.equal(validCron('0 25 * * *'), false);
  assert.deepEqual(nextCronRuns('0 9 31 2 *', now), []);
});
test('整理分支不会重叠，汇合节点位于依赖之后', () => {
  const nodes = ['s', 'a', 'b', 'e', 'loose'].map(id => ({ id, position: { x: 0, y: 0 } }));
  const edges = [{ source: 's', target: 'a' }, { source: 's', target: 'b' }, { source: 'a', target: 'e' }, { source: 'b', target: 'e' }];
  const layout = organizeWorkflow(nodes, edges);
  assert.equal(new Set(layout.map(node => `${node.position.x}:${node.position.y}`)).size, 5);
  assert.ok(layout[3].position.x > layout[1].position.x);
  assert.ok(layout[3].position.x > layout[2].position.x);
  assert.deepEqual(upstreamNodeIds('e', edges), new Set(['s', 'a', 'b']));
  assert.deepEqual(upstreamNodeIds('loose', edges), new Set());
  assert.equal(hasWorkflowCycle(nodes, edges), false);
  edges.push({ source: 'e', target: 'a' });
  assert.equal(hasWorkflowCycle(nodes, edges), true);
  assert.deepEqual(upstreamNodeIds('e', edges), new Set(['s', 'a', 'b']));
});
test('长链、重复连线和缺失端点保持布局与环检测一致', () => {
  const nodes = Array.from({ length: 10000 }, (_, i) => ({ id: String(i), position: { x: 0, y: 0 } }));
  const edges = nodes.slice(1).map(({ id }, i) => ({ source: String(i), target: id }));
  edges.push(edges[0], { source: 'unknown', target: '1' }, { source: '2', target: 'unknown' });
  assert.equal(hasWorkflowCycle(nodes, edges), false);
  assert.equal(organizeWorkflow(nodes, edges).at(-1)?.position.x, 60 + 9999 * 300);
  assert.equal(hasWorkflowCycle(nodes, [...edges, { source: '9999', target: '0' }]), true);
  assert.equal(hasWorkflowCycle(nodes, [{ source: '1', target: '1' }]), true);
});

const kinds = new Set(['start', 'source', 'write', 'end', 'system-source', 'text-source', 'python', 'excel-write', 'comment']);
const labels = { start: '开始', source: '集市数据源', write: '写入数据库', end: '结束' };
const makeNode = (kind: CollectorNodeKind, position = {x:0,y:0}) => ({
  id: kind, type: 'workflow', position, data: {kind, label: labels[kind as keyof typeof labels] ?? kind,
    config:kind === 'python'?{outputs:[{name:'result',type:'Object'}]}:{}}
} as CollectorNode);
const draft = (nodes: unknown[]) => workflowDraft({nodes},kinds,[],makeNode);
const config = (node: CollectorNode) => node.data.config as Record<string,unknown>;

test('仅替换尚未编辑的空白画布，保留连接和已有配置', () => {
  const graph = draft([{id:'market',kind:'source'},{id:'out',kind:'write'}]);
  assert.ok(isStarterFlow(graph.nodes,graph.edges));
  assert.equal(suggestedSlot(graph.nodes,graph.edges,'text-source')?.id,'market');
  assert.equal(suggestedSlot(graph.nodes,graph.edges,'excel-write')?.id,'out');
  const patched = workflowDraft({nodes:[{id:'market',kind:'source',config:{sql:"SELECT '$"+"{taskid}' AS d", limit:9,dsName:'wrong',token:'wrong'}}]},kinds,graph.nodes,makeNode,graph.edges);
  assert.deepEqual(config(patched.nodes[1]),{sql:"SELECT '$"+"{taskid}' AS d"});
  assert.equal(isStarterFlow(patched.nodes,patched.edges),false);
  assert.equal(suggestedSlot(patched.nodes,patched.edges,'text-source'),undefined);
  assert.equal(patched.nodes[2],graph.nodes[2]);
  assert.equal(patched.edges,graph.edges);
  assert.deepEqual(config(graph.nodes[1]),{});
  assert.throws(()=>workflowDraft({nodes:[{id:'unknown',kind:'python'}]},kinds,graph.nodes,makeNode,graph.edges),/完整/);
});

test('Agent 单链补齐起止、SQL 模式、Python 上游与输出，写入直接接入上游', () => {
  const script = 'def main(rows: list):\n    return {"rows": rows}';
  const graph = draft([{id:'db',kind:'system-source',config:{sql:'select id from sales_orders'}},
    {id:'clean',kind:'python',config:{script,runtimeId:'old'}},
    {id:'file',kind:'excel-write',config:{rows:'stale',outputPath:'orders-$'+'{taskid}.xlsx'}}]);
  assert.deepEqual(graph.nodes.map(n=>n.id),['start','db','clean','file','end']);
  assert.equal(graph.edges.length,4);
  assert.equal(config(graph.nodes[1]).mode,'sql');
  assert.deepEqual(config(graph.nodes[2]),{...pythonRows('db'),script});
  assert.deepEqual(config(graph.nodes[3]),{outputPath:'orders-$'+'{taskid}.xlsx'});
  assert.throws(()=>draft([{id:'db',kind:'system-source',config:{sql:'SELECT a FROM abc',table:'def'}}]),/指定读取方式/);
  assert.throws(()=>draft([{id:'w',kind:'write',config:{mode:'append',periodField:'date'}}]),/period-replace/);
  assert.throws(()=>draft([{id:'w',kind:'write',config:{table:'a',writeConfig:{table:'b'}}}]),/冲突/);
});

test('Agent 下载配置保留账期，脚本模板不拼接用户地址，拒绝非 HTTP、无主机及明文凭据', () => {
  const url='https://example.test/$'+'{taskid}.json';
  const job = draft([{id:'net',kind:'python',config:{url,jsonPath:'data.items'}}]);
  assert.deepEqual(config(job.nodes[1]),pythonDownload(url,'data.items'));
  assert.ok(!String(config(job.nodes[1]).script).includes(url));
  for (const bad of ['file:///x','http://','https://?id=1','https://example.test:abc','https://a:b@example.test/']) {
    assert.throws(()=>draft([{id:'net',kind:'python',config:{url:bad}}]),/下载地址/);
  }
});

test('只使用本轮已完整核对的唯一表，未完成、同名、过期或不匹配均不绑定', () => {
  const target = {id:'db',datasetId:'file',name:'示例库',table:'Sales',writeConfig:{datasetId:'file',table:'Sales'}};
  const other = {...target,id:'db2',datasetId:'file2',name:'第二库',writeConfig:{datasetId:'file2',table:'Sales'}};
  const targets = new WorkflowTargets('turn');
  const query = {table:'sales'}, named = {table:'Sales',connection:'示例库'};
  const stale = targets.lookup('sales','');
  const done = targets.lookup('sales','');
  stale([target]);
  assert.equal(targets.bind('write',query),query);
  done([target,other]);
  assert.equal(targets.bind('write',query),query);
  assert.deepEqual(targets.bind('write',named),target.writeConfig);
  assert.deepEqual(targets.bind('system-source',named),{connectionId:'db',table:'Sales'});
  const scoped = targets.lookup('Sales','示例库');
  assert.equal(targets.bind('write',named),named);
  scoped([target]);
  assert.equal(targets.bind('write',query),query);
  assert.deepEqual(targets.bind('write',named),target.writeConfig);
  const conflict = {...named,datasetId:'file2'};
  assert.equal(targets.bind('write',conflict),conflict);
  assert.equal(new WorkflowTargets('other').bind('write',named),named);
});
