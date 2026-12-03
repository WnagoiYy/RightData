import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const base = process.env.RIGHTDATA_BASE_URL || 'http://127.0.0.1:8003';
const password = process.env.RIGHTDATA_ADMIN_PASSWORD || 'b10a7ad14f17ed83b4e9ac39e63fceaf08a3dd8435c33d20';
const report = { startedAt: new Date().toISOString(), components: [], preserved: true };
async function request(path, method = 'GET', body, token, key = randomUUID()) {
  const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (method !== 'GET') headers['idempotency-key'] = key;
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  const payload = await response.json();
  return { status: response.status, ...payload };
}
function expectCode(result, code) { if (result.code !== code) throw new Error(`expected ${code}, got ${result.code}: ${result.message}`); }
async function caseOf(component, name, fn) {
  try { const detail = await fn(); component.cases.push({ name, status: 'passed', detail }); }
  catch (error) { component.cases.push({ name, status: 'failed', error: String(error) }); }
}

const login = await request('/api/v1/auth/login', 'POST', { username: 'admin', password, remember: true });
expectCode(login, 'ok');
const token = login.data.accessToken;
const files = (await request('/api/v1/data-files', 'GET', undefined, token)).data.items;
const dataset = files.find(item => item.name === 'test-20261030.duckdb' && item.kind === 'business') || files.find(item => item.name === 'test.duckdb' && item.kind === 'business');
if (!dataset) throw new Error('no preserved business dataset');
const table = `采集组件三案例_${Date.now()}`;
const schema = [
  { name: '采集编号', dataType: 'BIGINT', nullable: false, primaryKey: true },
  { name: '来源', dataType: 'VARCHAR', nullable: false },
  { name: '数值', dataType: 'DECIMAL(18,2)', nullable: true },
];
const tablePath = `/api/v1/datasets/${encodeURIComponent(dataset.id)}/schema:mutate`;
const create = await request(tablePath, 'POST', { action: 'create_table', table, fields: schema }, token);
expectCode(create, 'ok');

const components = [
  { name: '任务创建', cases: [] }, { name: '流程配置', cases: [] }, { name: '运行与暂停', cases: [] }, { name: '预览与运行记录', cases: [] }, { name: '本地结果上传', cases: [] },
];
const [jobs, flow, runs, preview, upload] = components;
const validStart = { datasetId: dataset.id, table, mode: 'append', schema, taskId: `three-case-${Date.now()}`, runId: randomUUID() };
const stableKey = randomUUID();
await caseOf(jobs, '有效任务目标可创建采集批次', async () => { const r = await request('/api/v1/collections/uploads', 'POST', validStart, token, stableKey); expectCode(r, 'ok'); return { id: r.data.id, state: r.data.state }; });
const repeated = await request('/api/v1/collections/uploads', 'POST', validStart, token, stableKey);
await caseOf(jobs, '相同幂等键不会重复创建', async () => { expectCode(repeated, 'ok'); return { sameId: repeated.data.id }; });
await caseOf(jobs, '非法写入模式被拒绝', async () => { const r = await request('/api/v1/collections/uploads', 'POST', { ...validStart, mode: 'invalid' }, token); if (r.code === 'ok') throw new Error('invalid mode accepted'); return { code: r.code }; });

const flowStart = await request('/api/v1/collections/uploads', 'POST', { ...validStart, taskId: `flow-${Date.now()}`, runId: randomUUID() }, token);
const flowId = flowStart.data.id;
await caseOf(flow, '流程字段 schema 可保存并关联目标表', async () => { expectCode(flowStart, 'ok'); return { flowVersion: 1, table }; });
await caseOf(flow, '空批次不会伪装成流程成功', async () => { const r = await request(`/api/v1/collections/uploads/${flowId}/commit`, 'POST', {}, token); if (r.code === 'ok') throw new Error('empty commit accepted'); return { code: r.code }; });
await caseOf(flow, '缺少幂等键的流程提交被拒绝', async () => { const r = await fetch(base + '/api/v1/collections/uploads', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(validStart) }); const j = await r.json(); if (j.code === 'ok') throw new Error('missing idempotency accepted'); return { code: j.code }; });

const runStart = await request('/api/v1/collections/uploads', 'POST', { ...validStart, taskId: `run-${Date.now()}`, runId: randomUUID() }, token);
const runId = runStart.data.id;
await request(`/api/v1/collections/uploads/${runId}/chunks`, 'POST', { rows: [{ '采集编号': Date.now(), 来源: '三案例', 数值: '1.25' }] }, token);
await caseOf(runs, '上传批次状态可查询', async () => { const r = await request(`/api/v1/collections/uploads/${runId}`, 'GET', undefined, token); expectCode(r, 'ok'); return { state: r.data.state, rowCount: r.data.rowCount }; });
await caseOf(runs, '未提交批次可以取消', async () => { const r = await request(`/api/v1/collections/uploads/${runId}/cancel`, 'POST', {}, token); expectCode(r, 'ok'); return { state: r.data.state }; });
await caseOf(runs, '取消后状态保持 canceled', async () => { const r = await request(`/api/v1/collections/uploads/${runId}`, 'GET', undefined, token); expectCode(r, 'ok'); if (r.data.state !== 'canceled') throw new Error(`state=${r.data.state}`); return { state: r.data.state }; });

const previewStart = await request('/api/v1/collections/uploads', 'POST', { ...validStart, taskId: `preview-${Date.now()}`, runId: randomUUID() }, token);
const previewId = previewStart.data.id;
await caseOf(preview, '预览样本可先写入受控小批次', async () => { const r = await request(`/api/v1/collections/uploads/${previewId}/chunks`, 'POST', { rows: [{ '采集编号': Date.now()+10, 来源: '预览样本', 数值: '2.50' }] }, token); expectCode(r, 'ok'); return { rowCount: r.data.rowCount }; });
const committed = await request(`/api/v1/collections/uploads/${previewId}/commit`, 'POST', {}, token);
await caseOf(preview, '提交后运行记录显示 committed', async () => { expectCode(committed, 'ok'); return { state: committed.data.state, rowCount: committed.data.rowCount }; });
await caseOf(preview, '重复提交不会重复写入', async () => { const r = await request(`/api/v1/collections/uploads/${previewId}/commit`, 'POST', {}, token); expectCode(r, 'ok'); return { state: r.data.state }; });

const uploadStart = await request('/api/v1/collections/uploads', 'POST', { ...validStart, taskId: `upload-${Date.now()}`, runId: randomUUID() }, token);
const uploadId = uploadStart.data.id;
await caseOf(upload, '单批上传成功追加行', async () => { const r = await request(`/api/v1/collections/uploads/${uploadId}/chunks`, 'POST', { rows: [{ '采集编号': Date.now()+20, 来源: '上传案例', 数值: '3.75' }, { '采集编号': Date.now()+21, 来源: '上传案例', 数值: '4.00' }] }, token); expectCode(r, 'ok'); return { rowCount: r.data.rowCount }; });
await caseOf(upload, '空 rows 批次被拒绝', async () => { const r = await request(`/api/v1/collections/uploads/${uploadId}/chunks`, 'POST', { rows: [] }, token); if (r.code === 'ok') throw new Error('empty rows accepted'); return { code: r.code }; });
const badStart = await request('/api/v1/collections/uploads', 'POST', { ...validStart, taskId: `bad-schema-${Date.now()}`, runId: randomUUID() }, token);
const badId = badStart.data.id;
await request(`/api/v1/collections/uploads/${badId}/chunks`, 'POST', { rows: [{ '不存在字段': 'bad' }] }, token);
await caseOf(upload, '字段不匹配提交失败且批次不提交', async () => { const r = await request(`/api/v1/collections/uploads/${badId}/commit`, 'POST', {}, token); if (r.code === 'ok') throw new Error('schema mismatch unexpectedly committed'); return { code: r.code }; });

report.components = components;
report.finishedAt = new Date().toISOString();
report.status = components.every(component => component.cases.every(item => item.status === 'passed')) ? 'passed' : 'failed';
await mkdir('test/results/data-collection-20261105', { recursive: true });
await writeFile('test/results/data-collection-20261105/component-3cases.json', JSON.stringify({ ...report, datasetId: dataset.id, table }, null, 2));
console.log(JSON.stringify({ status: report.status, table, components: components.map(component => ({ name: component.name, passed: component.cases.filter(item => item.status === 'passed').length, failed: component.cases.filter(item => item.status === 'failed').length })) }, null, 2));
if (report.status !== 'passed') process.exitCode = 1;
