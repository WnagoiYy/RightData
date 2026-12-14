import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { liveResponses } from './agent-responses.mjs';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';

import { desktop, backend, verifyBackend } from './agent-session.mjs';
const yesterday = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - 86400000));
const path = join(desktop.runtime, 'agent-sql-fixture.sqlite');
const database = new DatabaseSync(path);
database.exec(`CREATE TABLE IF NOT EXISTS sales (taskdate TEXT, city_id INTEGER, amount INTEGER);
  DELETE FROM sales;
  INSERT INTO sales VALUES ('2026-12-08',1,12),('2026-12-08',2,18),('2026-12-07',1,9999);`);
if (!['2026-12-07', '2026-12-08'].includes(yesterday)) {
  database.prepare('INSERT INTO sales VALUES (?,1,12),(?,2,18)').run(yesterday, yesterday);
}
database.close();
const sql = "SELECT city_id, SUM(amount) AS amount FROM sales WHERE taskdate = '${taskdate}' GROUP BY city_id UNION ALL SELECT 999, SUM(amount) FROM sales WHERE taskdate = '${taskdate}'";
const ids = ['sql-all', 'sql-city', 'sql-staff'];
const steps = [...ids, 'failing-sql', 'blocked-python'];
const node = (id, kind, config = {}) => ({ id, type: 'workflow', position: { x: 0, y: 0 }, data: { kind, label: id, config } });
const reads = ids.map(id => node(id, 'sql', { sql, databasePath: path, databaseType: 'sqlite' }));
const flow = { flowVersion: 1, nodes: [node('start', 'start'), ...reads,
  node('failing-sql', 'sql', { sql: 'SELECT missing FROM sales', databasePath: path }),
  node('blocked-python', 'python', { script: 'raise RuntimeError("AGENT_TEST_MUST_SKIP_PYTHON")' }), node('end', 'end')],
edges: steps.flatMap(id => [{ id: 'in-' + id, source: 'start', target: id }, { id: 'out-' + id, source: id, target: 'end' }]),
writeMode: 'append', uploadPolicy: 'manual' };

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${desktop.port}`);
const live = liveResponses();
const server = createServer(live.handle);
let removeTestJob;
try {
  const appPage = () => browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes(':1420'));
  await expect.poll(() => Boolean(appPage()), { timeout: 35_000 }).toBe(true);
  const page = appPage();
  assert.ok(page);
  await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/, () => {});
  const invoke = (command, args = {}) => page.evaluate(async ({ command, args }) => {
    try { return await window.__TAURI_INTERNALS__.invoke(command, args); }
    catch (error) { throw new Error(error?.message || String(error)); }
  }, { command, args });
  await verifyBackend(invoke);
  await page.goto('http://localhost:1420/#collector');
  await page.reload();
  const password = page.getByLabel('密码', { exact: true });
  const launch = page.getByRole('button', { name: '打开 AI 助手' });
  await expect(launch.or(password)).toBeVisible({ timeout: 45_000 });
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(backend.username);
    await password.fill(backend.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(launch).toBeVisible({ timeout: 45_000 });
  await page.evaluate(() => { location.hash = '#collector'; });
  if (process.env.RIGHTDATA_TEST_PYTHON) await invoke('python_settings_save', { input: { defaultPath: process.env.RIGHTDATA_TEST_PYTHON } });
  const all = await page.evaluate(async request => {
    const { collector } = await import('/src/lib/collector.ts');
    return collector.preview(request.flow, '2026-12-08', () => {}, { check: { field: 'city_id', value: '999' } });
  }, { flow });
  assert.equal(all.taskdate, '2026-12-08');
  assert.equal(all.steps.find(step => step.nodeId === 'failing-sql').state, 'failed');
  assert.equal(all.steps.find(step => step.nodeId === 'blocked-python').state, 'skipped');
  const selected = await page.evaluate(async request => {
    const { collector } = await import('/src/lib/collector.ts');
    return collector.preview(request.flow, '2026-12-08', () => {}, { nodeIds: request.ids, check: { field: 'city_id', value: 999, sumFields: ['amount'] } });
  }, { flow, ids });
  assert.deepEqual(selected.steps.map(step => step.nodeId), ['start', ...ids]);
  for (const step of selected.steps.slice(1)) {
    assert.equal(step.state, 'succeeded');
    assert.equal(step.detail.rowCount, 3);
    assert.equal(step.detail.check.matchedRows, 1);
    assert.equal(step.detail.check.passed, true);
    assert.equal(step.detail.check.groups[0].detailRows, 2);
    assert.equal(JSON.parse(step.detail.check.sample)[0].amount, 30);
  }
  assert.equal((await invoke('collector_job_list', { request: { scope: 'local' } })).items.length, 0);
  console.log('原生流程测试通过，三个 SQL 节点均读取 3 行，999 合计为 30。独立分支失败不会阻断其他 SQL，Python 节点跳过。');

  if (process.env.RIGHTDATA_TEST_CHANNEL_DAILY === '1') {
    assert.ok(process.env.DACP_JSESSIONID, '渠道日报只读测试需要已有的 DACP 会话');
    await invoke('dacp_credential_save', { request: { credential: process.env.DACP_JSESSIONID } });
    const template = JSON.parse(await readFile(new URL('../../deploy/examples/dacp-daily/channel-daily.flow.json', import.meta.url), 'utf8'));
    const channelSql = (await readFile(new URL('../../deploy/examples/dacp-daily/channel-metrics.sql', import.meta.url), 'utf8')).trim().split(/\r?\nUNION ALL\r?\n(?=SELECT '\$\{taskid\}' AS 账期)/);
    assert.equal(channelSql.length, 3);
    const labels = ['全渠道', '泛渠道', '指定工号'];
    const businessFlow = { ...template.job.flow,
      nodes: [node('start', 'start'), ...ids.map((id, index) => node(id, 'source', { sql: channelSql[index] })), node('end', 'end')],
      edges: ids.flatMap(id => [{ id: 'in-' + id, source: 'start', target: id }, { id: 'out-' + id, source: id, target: 'end' }]) };
    const check = template.job.flow.nodes.find(node => node.id === 'write').data.config.rollupCheck;
    const business = await page.evaluate(async input => {
      const { collector } = await import('/src/lib/collector.ts');
      return collector.preview(input.flow, undefined, () => {}, { datePreset: 'yesterday', nodeIds: input.ids, check: input.check });
    }, { flow: businessFlow, ids, check: { field: check.field, value: check.value } });
    assert.equal(business.taskdate, yesterday);
    for (const step of business.steps.filter(step => ids.includes(step.nodeId))) {
      console.log(labels[ids.indexOf(step.nodeId)], business.taskdate, step.state, step.detail.rowCount ?? '', '999 行数', step.detail.check?.matchedRows ?? '', step.detail.error ?? '');
    }
    if (business.steps.some(step => step.state === 'failed')) {
      const probe = { ...businessFlow, nodes: [node('start', 'start'), node('probe', 'source', { sql: 'SELECT 1 AS connected' }), node('end', 'end')],
        edges: [{ id: 'in-probe', source: 'start', target: 'probe' }, { id: 'out-probe', source: 'probe', target: 'end' }] };
      const connectivity = await page.evaluate(async candidate => {
        const { collector } = await import('/src/lib/collector.ts');
        return collector.preview(candidate, undefined, () => {}, { datePreset: 'yesterday', nodeIds: ['probe'] });
      }, probe);
      const ping = connectivity.steps.find(step => step.nodeId === 'probe');
      console.log('同一集市连接 SELECT 1', ping.state, ping.detail.error ?? '');
    }
    if (!business.steps.filter(step => ids.includes(step.nodeId)).every(step => step.state === 'succeeded' && step.detail.check?.matchedRows === 1)) {
      process.exitCode = 1;
    }
    assert.equal((await invoke('collector_job_list', { request: { scope: 'local' } })).items.length, 0);
  }

  if (process.env.RIGHTDATA_TEST_AGENT_LIVE_KEY) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await invoke('ai_settings_save', { input: { provider: 'openai-compatible', protocol: 'responses', baseUrl: `http://127.0.0.1:${server.address().port}/live/v1`,
      model: process.env.RIGHTDATA_TEST_AGENT_LIVE_MODEL, apiKey: live.token } });
    await page.evaluate(() => { location.hash = 'collector'; });
    await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible({ timeout: 30_000 });
    await launch.click();
    const panel = page.getByRole('complementary', { name: 'AI 助手' });
    if (process.env.RIGHTDATA_TEST_AGENT_TRACE) {
      await page.evaluate(() => {
        window.__agentTestErrors = new Set();
        new MutationObserver(() => {
          for (const node of document.querySelectorAll('.ant-notification-notice-description')) {
            if (node.textContent) window.__agentTestErrors.add(node.textContent.slice(0, 160));
          }
        }).observe(document.body, { childList: true, subtree: true });
      });
    }
    const ask = async (text, save = false) => {
      const input = panel.getByPlaceholder('给 AI 助手发消息');
      await input.fill(text);
      await input.press('Enter');
      const newChat = panel.getByRole('button', { name: '新建聊天' });
      await expect(newChat).toBeDisabled();
      if (save) {
        const confirm = panel.getByRole('button', { name: '确认保存' });
        await expect.poll(async () => await confirm.isVisible() || await newChat.isEnabled(), { timeout: 235_000 }).toBe(true);
        if (!await confirm.isVisible()) {
          const reasons = await page.evaluate(() => [...(window.__agentTestErrors ?? [])]);
          assert.fail('本轮已结束，但 Agent 未请求保存。' + reasons.join('，'));
        }
        await confirm.click();
      }
      await expect(newChat).toBeEnabled({ timeout: 245_000 });
    };
    const databasePath = path.replaceAll('\\', '/');
    const defaults = process.env.RIGHTDATA_TEST_AGENT_DEFAULTS === '1';
    if (!defaults) {
      const before = (await invoke('agent_threads')).length;
      await ask('我需要测试三条 SQL。尚未提供账期，请用 ask_user 问我具体日期，再等我补充。');
      const firstThread = (await invoke('agent_threads'))[0];
      const firstTurn = await invoke('agent_messages', { threadId: firstThread.id });
      assert.equal((await invoke('agent_threads')).length, before + 1);
      assert.match(firstTurn.at(-1).text, /账期|日期/);
    }
    if (process.env.RIGHTDATA_TEST_AGENT_CHANNEL !== '1') {
    const dateInstruction = defaults ? '默认用前一天测试，结果表尚未确认，先测取数。' : '账期 2026-12-08。';
    await ask(`${dateInstruction}请画未命名测试草稿，使用三个独立并行的本机 SQL 节点，ID 为 ${ids.join('、')}，都连接开始和结束，每个节点 databaseType=sqlite，databasePath=${databasePath}，SQL 都用 ${sql}。先调用 draft_workflow，再调用 test_workflow 测试这三个节点并核对 city_id=999。仅测试。`);
    await expect(page.locator('.react-flow__edge')).toHaveCount(6);
    await expect(panel.getByText('测试流程', { exact: true }).last()).toBeVisible();
    const thread = (await invoke('agent_threads'))[0];
    const messages = await invoke('agent_messages', { threadId: thread.id });
    assert.equal(messages.length, defaults ? 2 : 4);
    assert.equal(messages.at(-1).activities?.findLast(activity => activity.label === '测试流程')?.status, 'succeeded');
    assert.match(messages.at(-1).text, /30/);
    assert.equal((await invoke('collector_job_list', { request: { scope: 'local' } })).items.length, 0);
    if (defaults) assert.match(messages.at(-1).text, new RegExp(yesterday));
    console.log(defaults ? '真实模型直接按前一天测试三条 SQL，未要求填写日期或写入表，回复包含实际合计 30。'
      : '真实模型完成提问、接收日期、连接三条 SQL 并测试，回复包含实际合计 30。');
    }

    if (process.env.RIGHTDATA_TEST_AGENT_CHANNEL === '1') {
      const api = (route, body, key) => page.evaluate(async ({ route, body, key }) => {
        const { api } = await import('/src/lib/api.ts');
        return api.request(route, body == null ? undefined : { method: 'POST', body, idempotencyKey: key });
      }, { route, body, key });
      const template = JSON.parse(await readFile(new URL('../../deploy/examples/dacp-daily/channel-daily.flow.json', import.meta.url), 'utf8'));
      const expectedCheck = template.job.flow.nodes.find(node => node.id === 'write').data.config.rollupCheck;
      const groups = expectedCheck.expectedGroups;
      const metrics = expectedCheck.sumFields;
      const fileName = `agent-channel-${randomUUID().slice(0, 8)}.duckdb`;
      const existing = (await api('/api/v1/data-connections')).items.find(connection => connection.name === '运营日报');
      const dest = existing ? { id: existing.datasetId } : await api('/api/v1/data-files', { name: fileName, password: randomUUID() });
      if (!existing) await api('/api/v1/connections', { fileId: dest.id, name: '运营日报' });
      const dataset = `/api/v1/datasets/${dest.id}`;
      const records = `${dataset}/tables/${encodeURIComponent('渠道日报')}`;
      const fields = ['账期', '渠道口径', 'city_id', ...metrics].map(name => ({
        name, dataType: metrics.includes(name) ? 'BIGINT' : 'VARCHAR', nullable: false
      }));
      if (!existing) await api(`${dataset}/schema:mutate`, { action: 'create_table', table: '渠道日报', fields }, randomUUID());
      const values = Object.fromEntries(metrics.map(name => [name, 777]));
      const targetDate = yesterday.replaceAll('-', '');
      const old = { ...values, '账期': '20000101', '渠道口径': groups[0], city_id: '851' };
      const stale = { ...old, '账期': targetDate };
      const seeded = [old, stale].flatMap(values => [
        { action: 'delete', filter: { field: '账期', op: 'eq', value: values['账期'] } }, { action: 'insert', values }
      ]);
      await api(`${records}/records:mutate`, { operations: seeded }, randomUUID());
      const fixture = new DatabaseSync(path);
      fixture.exec('CREATE TABLE IF NOT EXISTS channel_rows (period TEXT, channel TEXT, city TEXT, units INTEGER); DELETE FROM channel_rows;');
      const row = fixture.prepare('INSERT INTO channel_rows VALUES (?, ?, ?, ?)');
      groups.forEach((group, index) => {
        row.run(targetDate, group, '851', 10 + index);
        row.run(targetDate, group, '852', 20 + index);
        row.run(targetDate, group, '999', 30 + 2 * index);
      });
      fixture.close();
      const channelQuery = `SELECT period AS "账期", channel AS "渠道口径", city AS city_id,${metrics.map(name => `units AS "${name}"`).join(',')} FROM channel_rows WHERE period='${'${taskid}'}' ORDER BY channel,city`;
      await panel.getByRole('button', { name: '新建聊天' }).click();
      await ask(`在本机新建「渠道日报 Agent 验证」流程。先核对目标表，连接「运营日报」，表「渠道日报」，绑定唯一查到的目标。用本机 SQLite 代替集市，路径 ${databasePath}，统计节点 ID 为 channel-sql，数据库类型 sqlite，SQL 为 ${channelQuery}。三种渠道同表，按账期只覆盖当天、保留历史，写入前核对每个渠道只有一条 city_id=999 且 15 项合计都与明细一致。先连完整流程，直接按前一天用该统计节点实际只读测试，全渠道、泛渠道、指定工号都要核对。检查通过后保存流程，保持停用。`, true);
      const active = (await invoke('agent_threads'))[0];
      const history = await invoke('agent_messages', { threadId: active.id });
      const actions = history.at(-1).activities;
      for (const label of ['核对目标表', '生成流程草稿', '测试流程', '保存流程']) {
        assert.ok(actions.some(action => action.label === label && action.status === 'succeeded'), `Agent 未完成 ${label}`);
      }
      assert.ok(actions.findIndex(action => action.label === '核对目标表') < actions.findIndex(action => action.label === '生成流程草稿'));
      const job = (await invoke('collector_job_list', { request: { scope: 'local' } })).items.find(item => item.name === '渠道日报 Agent 验证');
      assert.ok(job);
      removeTestJob = () => invoke('collector_job_delete', { request: { id: job.id } });
      assert.equal(job.enabled, false);
      const sink = job.flow.nodes.find(node => node.data.kind === 'write').data.config;
      assert.equal(sink.mode, 'period-replace');
      assert.equal(sink.periodField, '账期');
      assert.equal(sink.datasetId, dest.id);
      assert.equal(sink.table, '渠道日报');
      assert.deepEqual(new Set(sink.rollupCheck.sumFields), new Set(metrics));
      assert.deepEqual(new Set(sink.rollupCheck.expectedGroups), new Set(groups));
      const recorded = await page.evaluate(async ({ flow, check }) => {
        const { collector } = await import('/src/lib/collector.ts');
        return collector.preview(flow, undefined, () => {}, { datePreset: 'yesterday', nodeIds: ['channel-sql'], check });
      }, { flow: job.flow, check: expectedCheck });
      const reconciliation = recorded.steps.find(step => step.nodeId === 'channel-sql').detail.check;
      assert.equal(recorded.taskdate, yesterday);
      assert.equal(reconciliation.passed, true);
      assert.equal(reconciliation.groups.length, 3);
      assert.ok(reconciliation.groups.every(group => group.totalRows === 1 && group.detailRows === 2 && group.passed));
      assert.ok(recorded.steps.find(step => step.nodeId === 'channel-sql').detail.writePreflight.some(check => check.ok));
      const badFlow = structuredClone(job.flow);
      badFlow.nodes.find(node => node.data.kind === 'write').data.config.periodFormat = 'iso';
      const rejected = await page.evaluate(async flow => {
        const { collector } = await import('/src/lib/collector.ts');
        return collector.preview(flow, undefined, () => {}, { datePreset: 'yesterday', nodeIds: ['channel-sql'] });
      }, badFlow);
      assert.ok(rejected.steps.find(step => step.nodeId === 'channel-sql').detail.writePreflight.some(check => !check.ok));
      assert.equal((await api(`${records}/query`, { limit: 20 })).total, 2);
      const run = await invoke('collector_run_start', { request: { jobId: job.id, date: yesterday } });
      const findRun = async () => (await invoke('collector_run_list', { request: { jobId: job.id } })).items.find(item => item.id === run.runId);
      await expect.poll(async () => (await findRun())?.state, { timeout: 35_000 }).not.toBe('running');
      const completed = await findRun();
      assert.equal(completed.state, 'succeeded', completed.error);
      const after = await api(`${records}/query`, { limit: 20 });
      assert.equal(after.total, 10);
      const historyRow = after.rows.find(item => item['账期'] === old['账期']);
      assert.equal(historyRow['渠道口径'], old['渠道口径']);
      assert.equal(historyRow.city_id, old.city_id);
      for (const metric of metrics) assert.equal(Number(historyRow[metric]), old[metric]);
      for (const [index, group] of groups.entries()) {
        const current = after.rows.filter(item => item['账期'] === targetDate && item['渠道口径'] === group);
        assert.equal(current.length, 3);
        for (const [city, value] of [['851', 10 + index], ['852', 20 + index], ['999', 30 + 2 * index]]) {
          const matching = current.filter(item => String(item.city_id) === city);
          assert.equal(matching.length, 1);
          for (const metric of metrics) assert.equal(Number(matching[0][metric]), value);
        }
      }
      console.log(`内置 Agent 查表、建流程、测试并保存成功。账期 ${yesterday} 三种渠道各 1 行合计、2 行明细，45 项核对通过；正式写入路径替换当期 1 行为 9 行，历史行保留。`);

      if (process.env.RIGHTDATA_TEST_AGENT_CHANNEL_ACTUAL === '1' || process.env.RIGHTDATA_TEST_CHANNEL_DAILY === '1') {
        assert.ok(process.env.DACP_JSESSIONID, '集市只读测试需要已有的 DACP 会话');
        await invoke('dacp_credential_save', { request: { credential: process.env.DACP_JSESSIONID } });
        await invoke('collector_job_transfer', { request: { action: 'import', text: JSON.stringify(template) } });
        await panel.getByRole('button', { name: '收起 AI 助手' }).click();
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await page.getByRole('row').filter({ hasText: '渠道日报入库' }).getByRole('button', { name: '编辑' }).click();
        await launch.click();
        await panel.getByRole('button', { name: '新建聊天' }).click();
        await ask('请使用当前渠道日报模板的原集市连接，用前一天实际只读测试。选择合并节点 channel-merge 及依赖，合计核对只对 channel-merge 结果做，逐项核对三种渠道 city_id=999 的 15 项指标与明细。若集市连接报错，用原连接的探测工具确认。只读测试。');
        const channelThread = (await invoke('agent_threads'))[0];
        const channelTurn = (await invoke('agent_messages', { threadId: channelThread.id })).at(-1);
        assert.ok(channelTurn.activities.some(action => action.label === '测试流程'));
        console.log('内置 Agent 同模板集市只读测试：', channelTurn.activities.filter(action => action.label === '测试流程').map(({ status, detail }) => ({ status, detail })));
        assert.match(channelTurn.text, new RegExp(yesterday));
        assert.ok(channelTurn.activities.some(action => action.label === '测试流程' && action.status === 'succeeded'), '实际集市核对未通过');
      }
    }
  }
} finally {
  if (server.listening) server.close();
  if (live.usage.requests) console.log('Responses 用量', JSON.stringify(live.usage));
  if (live.errors.length) console.log(live.errors);
  try { await removeTestJob?.(); }
  finally { await browser.close(); }
}
