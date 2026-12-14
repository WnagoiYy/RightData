import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { liveResponses } from './agent-responses.mjs';
import { fileURLToPath } from 'node:url';
import { chromium, expect as baseExpect } from '../../client/node_modules/@playwright/test/index.mjs';

import { desktop as native, backend, verifyBackend } from './agent-session.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const expect = baseExpect.configure({ timeout: 30_000 });
const modelCalls = [];
let mcpCalls = 0;
let fileId;
const fixtureName = 'agent-sales-fixture-' + crypto.randomUUID().slice(0, 8) + '.csv';
const toolResults = new Map();
const reportIntent = '分析一下我的订单情况';
const filteredReportIntent = '按当前筛选重新分析我的订单情况';
const groupedReportIntent = '分地区汇总当前筛选结果的金额';
const liveKey = process.env.RIGHTDATA_TEST_AGENT_LIVE_KEY;
const liveUrl = process.env.RIGHTDATA_TEST_AGENT_LIVE_URL;
const { handle: relay, errors: liveErrors, usage, token } = liveResponses();
let client;
let browser;
const content = message => Array.isArray(message?.content)
  ? message.content.map(part => part.text || '').join('') : message?.content;
const model = createServer(async (req, res) => {
  try {
    if (req.url === '/live/v1/responses') return relay(req, res);
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    if (req.url === '/mcp') {
      if (body.id == null) { res.writeHead(202).end(); return; }
      const result = body.method === 'initialize' ? {
        protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agent-test', version: '1' },
      } : body.method === 'tools/list' ? {
        tools: [{ name: 'sample', description: '读取测试数据', inputSchema: { type: 'object', properties: {} } }],
      } : { content: [{ type: 'text', text: 'MCP 测试结果' }] };
      if (body.method === 'tools/call') mcpCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer isolated-agent-key');
    modelCalls.push(body);
    const tools = body.tools?.map(item => item.function.name) || [];
    const result = body.messages.findLast(entry => entry.role === 'tool');
    const intent = content(body.messages.findLast(entry => entry.role === 'user'));
    const toolValue = result ? JSON.parse(content(result)) : undefined;
    const chained = intent === '查找销售文件并按地市统计金额';
    const toolName = chained ? (toolValue?.items ? 'python_analyze' : 'list_files') : ({
      '从测试 MCP 读取数据': 'mcp_tool_1',
      '为测试员预填表单': 'prefill_user',
      '列出我能访问的菜单': 'list_my_menus',
      '寻找 Agent 联调销售文件': 'list_files',
      '检查配置的 Python': 'python_version',
      [reportIntent]: 'analyze_current_report',
      [filteredReportIntent]: 'analyze_current_report',
      [groupedReportIntent]: 'analyze_current_report',
    })[intent] || 'draft_workflow';
    const groupAfterOverview = intent === groupedReportIntent && toolValue?.metrics;
    const call = (!result || chained && toolValue?.items || groupAfterOverview) && tools.includes(toolName);
    if (result && !call) toolResults.set(intent, toolValue);
    const args = toolName === 'prefill_user' ? { username: 'agent-fixture-user', displayName: 'Agent 测试员' } :
      toolName === 'list_files' ? { search: fixtureName } :
      toolName === 'python_analyze' ? { fileId: toolValue.items[0].id, groupBy: '地市', metric: '金额' } :
      groupAfterOverview ? { groupBy: 'region', metric: 'amount' } :
      toolName === 'draft_workflow' ? {
        name: 'Agent 原生流程',
        nodes: [{ id: 'start', kind: 'start' }, { id: 'check', kind: 'condition', label: '校验账期' }, { id: 'end', kind: 'end' }],
        edges: [{ source: 'start', target: 'check' }, { source: 'check', target: 'end' }],
      } : {};
    const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'agent-test-chunk', object: 'chat.completion.chunk', created: 1, model: 'isolated-agent',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    setTimeout(() => {
      if (call) {
        emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_test', type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }] });
        emit({}, 'tool_calls');
      } else {
        emit({ role: 'assistant', content: result ? '测试工具已返回。' : '测试回复。' });
        emit({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    }, 20);
  } catch { res.writeHead(500).end(); }
});

async function attach() {
  const deadline = Date.now() + 90_000;
  let cause;
  while (Date.now() < deadline) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + native.port, { timeout: 5000 });
      const page = browser.contexts()[0]?.pages().find(item => item.url().includes(':1420'));
      if (page) {
        page.setDefaultNavigationTimeout(90_000);
        // Keep unrelated Vite hot updates out of this isolated WebView during a run.
        await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/, () => {});
        return page;
      }
      await browser.close();
    } catch (error) { cause = error; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('找不到测试客户端 WebView', { cause });
}

function invoke(page, command, args = {}) {
  return page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
}

async function login(page) {
  const button = page.getByRole('button', { name: '打开 AI 助手' });
  const password = page.getByLabel('密码', { exact: true });
  await expect(button.or(password).first()).toBeVisible({ timeout: 45_000 });
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(backend.username);
    await password.fill(backend.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(button).toBeVisible({ timeout: 45_000 });
}

async function submit(panel, text) {
  const input = panel.getByPlaceholder('给 AI 助手发消息');
  await input.fill(text);
  await input.press('Enter');
}

async function checkReportReplay(page, thread, expected) {
  const history = await invoke(page, 'agent_messages', { threadId: thread.id });
  const { applied } = history.at(-1).activities.find(item => item.report).report;
  const analyses = [{}, ...['region', 'product', 'order_date'].flatMap(groupBy =>
    ['amount', 'quantity'].map(metric => ({ groupBy, metric }))), { metric: 'amount' }];
  const node = (kind, config = {}) => ({ id: kind, type: 'workflow', position: { x: 0, y: 0 }, data: { kind, label: kind, config } });
  const id = crypto.randomUUID();
  await invoke(page, 'collector_job_save', { input: {
    id, name: 'Agent 报表回放 ' + id.slice(0, 8), enabled: true, source: 'analysis', table: '', flow: {
      flowVersion: 1, writeMode: 'append', uploadPolicy: 'manual', schedule: { enabled: false, mode: 'cron', timezone: 'Asia/Shanghai', dateOffsetDays: 0 },
      nodes: [node('start'), node('report-analysis', { applied, analyses }), node('end')],
      edges: [{ id: 'in', source: 'start', target: 'report-analysis' }, { id: 'out', source: 'report-analysis', target: 'end' }],
    },
  } });
  try {
    const start = performance.now();
    const outcome = await invoke(page, 'collector_run_start', { request: { jobId: id } });
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(outcome.state, 'succeeded');
    const result = outcome.outputs['report-analysis'];
    assert.equal(result.analyses.length, analyses.length);
    assert.deepEqual(result.analyses[0], expected);
    for (const [i, args] of analyses.entries()) {
      const item = result.analyses[i];
      assert.equal(item.groupBy ?? undefined, args.groupBy);
      assert.equal(item.metric ?? undefined, args.metric);
      assert.equal(item.analyzedRows, 120);
      if (i && !item.groupsTruncated) {
        assert.equal(item.groups.reduce((total, group) => total + group.rowCount, 0), 120);
      }
    }
    assert.equal(Number(result.analyses.at(-1).groups[0].sum), 274779.80);
    assert.equal(JSON.stringify(result).includes('filterValue'), false);
    console.log('报表回放', JSON.stringify({ elapsedMs, analyses: analyses.length, rows: result.rowCount,
      digest: createHash('sha256').update(JSON.stringify(result)).digest('hex') }));
  } finally {
    await invoke(page, 'collector_job_delete', { request: { id } });
  }
}

async function openOrdersReport(page) {
  const api = async (path, body) => (await invoke(page, 'api_request', { request: {
    path, method: body ? 'PUT' : 'GET', body, idempotencyKey: body ? crypto.randomUUID() : undefined,
  } })).data.data;
  const { items } = await api('/api/v1/data-connections');
  const dataset = items.find(item => item.name === '示例数据库');
  assert.ok(dataset);
  const suffix = crypto.randomUUID().slice(0, 8);
  const reportId = 'agent-orders-report-' + suffix;
  await api('/api/v1/configs/' + reportId, { kind: 'report', name: '订单报表', version: 0, body: {
    enabled: true, canSearch: true, canDownload: false, pageSize: 10,
    source: { datasetId: dataset.datasetId, table: 'sales_orders' },
    sortRules: ['order_id asc'],
    fields: [
      { fieldName: 'order_id', labelName: '订单ID', isShow: true },
      { fieldName: 'order_date', labelName: '下单日期', isShow: true },
      { fieldName: 'region', labelName: '地区', isShow: true, searchType: '文本精确匹配' },
      { fieldName: 'product', labelName: '商品', isShow: true },
      { fieldName: 'quantity', labelName: '数量', isShow: true },
      { fieldName: 'amount', labelName: '金额', isShow: true, searchType: '数字范围' },
      { fieldName: 'unit_price', labelName: '隐藏单价', isShow: false },
    ],
  } });
  await api('/api/v1/configs/agent-orders-menu-' + suffix, { kind: 'menu', name: '新建菜单', version: 0, body: {
    enabled: true, resourceId: reportId, resourceKind: 'report',
  } });
  const { items: menus } = await api('/api/v1/menus');
  const menu = menus.find(item => item.resourceId === reportId);
  assert.ok(menu);
  await page.goto('http://localhost:1420/#resource:' + menu.id);
  await page.reload({ waitUntil: 'commit' });
  await expect(page.getByText('无线鼠标', { exact: true }).first()).toBeVisible({ timeout: 90_000 });
  return menu;
}

try {
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const address = 'http://127.0.0.1:' + model.address().port;
  let page = await attach();
  await verifyBackend(command => invoke(page, command));
  await page.reload({ waitUntil: 'commit' });
  await login(page);
  const oldThreads = (await invoke(page, 'agent_threads')).length;
  await invoke(page, 'ai_settings_save', { input: { provider: 'openai-compatible', protocol: 'chat-completions', baseUrl: address + '/v1', model: 'isolated-agent', apiKey: 'isolated-agent-key' } });
  const extensions = await invoke(page, 'agent_extensions');
  const skillDir = join(extensions.directory, 'skills', 'test-flow');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: test-flow\ndescription: 流程测试\n---\n以北京时间校验账期。');
  await writeFile(join(extensions.directory, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: { url: address + '/mcp' } } }));
  await page.goto('http://localhost:1420/#collector');
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: '打开 AI 助手' }).click();
  const panel = page.getByRole('complementary', { name: 'AI 助手' });
  await panel.getByRole('button', { name: '技能与 MCP' }).click();
  await panel.getByLabel('技能', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: /^test-flow$/ }).click();
  await submit(panel, '生成原生流程');
  await expect(page.getByLabel('流程名称')).toHaveValue('Agent 原生流程', { timeout: 30_000 });
  await expect(panel.getByText('测试工具已返回。')).toBeVisible();
  assert.ok(content(modelCalls[0].messages[0]).includes('以北京时间校验账期'));
  assert.ok(modelCalls.find(call => call.messages.some(message => message.role === 'tool')));
  assert.equal((await invoke(page, 'collector_job_list', { request: { scope: 'local' } })).items.length, 0);
  await expect.poll(async () => (await invoke(page, 'agent_messages', { threadId: (await invoke(page, 'agent_threads'))[0].id })).length).toBe(2);

  await page.evaluate(() => { location.hash = '#users'; });
  await expect(page.getByRole('button', { name: /新建用户/ })).toBeVisible();
  await submit(panel, '为测试员预填表单');
  const dialog = page.getByRole('dialog', { name: '新建用户' });
  await expect(dialog.getByLabel('账号', { exact: true })).toHaveValue('agent-fixture-user');
  await expect(dialog.getByLabel('初始密码')).toHaveValue('');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect.poll(async () => (await invoke(page, 'agent_messages', { threadId: (await invoke(page, 'agent_threads'))[0].id })).length).toBe(4);
  await panel.getByLabel('MCP 服务').click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: /^fixture$/ }).click();
  await submit(panel, '从测试 MCP 读取数据');
  await expect(panel.getByRole('button', { name: '运行工具' })).toBeVisible({ timeout: 30_000 });
  assert.equal(mcpCalls, 0);
  await panel.getByRole('button', { name: '运行工具' }).click();
  await expect.poll(() => mcpCalls).toBe(1);
  await expect.poll(async () => (await invoke(page, 'agent_messages', { threadId: (await invoke(page, 'agent_threads'))[0].id })).length).toBe(6);
  assert.ok((await stat(join(extensions.directory, '..', 'agent.sqlite3'))).size > 0);

  await browser.close();
  browser = undefined;
  process.kill(native.pid);
  await expect.poll(() => {
    try { process.kill(native.pid, 0); return false; } catch { return true; }
  }, { timeout: 15_000 }).toBe(true);
  client = spawn(native.executable, [], { cwd: join(root, 'client'), windowsHide: true,
    stdio: process.env.RIGHTDATA_TEST_AGENT_TRACE ? 'inherit' : 'ignore', env: {
    ...process.env, RIGHTDATA_TEST_AGENT_LIVE_KEY: undefined, RIGHTDATA_NETWORK_PIPE: native.pipe, RIGHTDATA_CLIENT_DATA_DIR: join(native.runtime, 'state'),
    WEBVIEW2_USER_DATA_FOLDER: join(native.runtime, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + native.port,
    RIGHTDATA_TEST_DEBUG_PORT: String(native.port),
  } });
  page = await attach();
  await login(page);
  const threads = await invoke(page, 'agent_threads');
  assert.equal(threads.length, oldThreads + 1);
  assert.equal((await invoke(page, 'agent_messages', { threadId: threads[0].id })).length, 6);
  console.log('原生测试通过：模型流式调用、流程草稿、用户预填、技能、MCP 确认及重启后恢复聊天。');
  const python = process.env.RIGHTDATA_TEST_PYTHON;
  let orderMenu;
  if (python) {
    await invoke(page, 'python_settings_save', { input: { defaultPath: python } });
    const upload = await invoke(page, 'api_upload', { request: {
      path: '/api/v1/files', method: 'POST', fileName: fixtureName,
      bytes: Array.from(Buffer.from('地市,金额\n贵阳,10.50\n遵义,15\n贵阳,35.00\n', 'utf8')),
      mediaType: 'text/csv', fields: {},
    } });
    fileId = upload.data.data.id || upload.data.data.file?.id;
    assert.ok(fileId);
    await page.evaluate(() => { location.hash = '#files'; });
    await page.getByRole('button', { name: '打开 AI 助手' }).click();
    const dataPanel = page.getByRole('complementary', { name: 'AI 助手' });
    for (const [index, prompt] of ['列出我能访问的菜单', '寻找 Agent 联调销售文件', '检查配置的 Python', '查找销售文件并按地市统计金额'].entries()) {
      await submit(dataPanel, prompt);
      await expect.poll(() => toolResults.has(prompt), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => {
        const thread = (await invoke(page, 'agent_threads')).find(item => item.title === '列出我能访问的菜单');
        return thread ? (await invoke(page, 'agent_messages', { threadId: thread.id })).length : 0;
      }).toBe((index + 1) * 2);
      await expect(dataPanel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
    }
    assert.ok(content(modelCalls.find(call => content(call.messages.findLast(entry => entry.role === 'user')) === '列出我能访问的菜单').messages[0]).includes('文件管理'));
    assert.ok(toolResults.get('列出我能访问的菜单').items.some(item => item.page === 'agent' && item.hidden));
    assert.ok(toolResults.get('寻找 Agent 联调销售文件').items.some(item => item.id === fileId));
    assert.match(toolResults.get('检查配置的 Python').pythonVersion, /^3\./);
    const metrics = toolResults.get('查找销售文件并按地市统计金额');
    assert.equal(metrics.rowCount, 3);
    assert.deepEqual(metrics.groups[0], { group: '贵阳', rowCount: 2, numericCount: 2, sum: '45.50', mean: '22.75', min: '10.50', max: '35.00' });
    assert.equal(metrics.groups[1].sum, '15');
    console.log('原生数据工具通过：当前菜单、文件检索和读取、配置的 Python 运行和分组统计。');
    await dataPanel.getByRole('button', { name: '收起 AI 助手' }).click();

    orderMenu = await openOrdersReport(page);
    await page.getByRole('button', { name: '打开 AI 助手' }).click();
    await submit(dataPanel, reportIntent);
    await expect.poll(() => toolResults.has(reportIntent), { timeout: 30_000 }).toBe(true);
    const orders = toolResults.get(reportIntent);
    assert.equal(orders.report, '订单报表');
    assert.equal(orders.totalRows, 120);
    assert.equal(orders.analyzedRows, 120);
    assert.equal(orders.complete, true);
    assert.equal(orders.distinctIdentifiers.order_id, 120);
    assert.equal(orders.metrics.quantity.sum, '600');
    assert.equal(Number(orders.metrics.amount.sum), 274779.80);
    assert.equal(orders.fields.some(field => field.name === 'unit_price'), false);
    assert.equal(orders.dimensions.region.top.length, 4);
    const reportPreamble = content(modelCalls.find(call => content(call.messages.at(-1)) === reportIntent).messages[0]);
    assert.match(reportPreamble, /"title":"新建菜单"/);
    assert.match(reportPreamble, /"report":"订单报表"/);
    assert.doesNotMatch(reportPreamble, /agent-orders-report|order_id|无线鼠标/);
    await expect(dataPanel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
    await expect(dataPanel.getByText('读取当前报表', { exact: true })).toBeVisible();
    await expect(dataPanel.getByText('统计报表数据', { exact: true })).toBeVisible();
    await checkReportReplay(page, (await invoke(page, 'agent_threads')).find(item => item.title === reportIntent), orders);
    await dataPanel.getByRole('button', { name: '筛选地区：华东', exact: true }).click();
    await expect(page.getByText('地区 · 华东', { exact: true })).toBeVisible();
    await expect(page.getByText('共 30 条', { exact: true })).toBeVisible();
    await expect(page.locator('main').getByText('华南', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.getByText('共 120 条', { exact: true })).toBeVisible();

    await dataPanel.getByRole('button', { name: '收起 AI 助手' }).click();
    await page.getByLabel('金额 起始值', { exact: true }).fill('3000');
    await page.getByLabel('金额 结束值', { exact: true }).fill('10000');
    const filteredTotal = 21;
    await page.getByRole('button', { name: '查询', exact: true }).click();
    await expect(page.getByText(`共 ${filteredTotal} 条`, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '打开 AI 助手' }).click();
    await submit(dataPanel, filteredReportIntent);
    await expect.poll(() => toolResults.has(filteredReportIntent), { timeout: 30_000 }).toBe(true);
    const filteredOrders = toolResults.get(filteredReportIntent);
    assert.equal(filteredOrders.hasFilters, true);
    assert.equal(filteredOrders.totalRows, filteredTotal);
    assert.equal(filteredOrders.analyzedRows, filteredTotal);
    assert.ok(Number(filteredOrders.metrics.amount.min) >= 3000);
    assert.ok(Number(filteredOrders.metrics.amount.max) <= 10000);
    const filteredPreamble = content(modelCalls.find(call => content(call.messages.at(-1)) === filteredReportIntent).messages[0]);
    assert.doesNotMatch(filteredPreamble, /3000|10000/);
    await expect(dataPanel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
    await page.getByLabel('金额 起始值', { exact: true }).fill('5000');
    await submit(dataPanel, groupedReportIntent);
    await expect.poll(() => toolResults.has(groupedReportIntent), { timeout: 30_000 }).toBe(true);
    const grouped = toolResults.get(groupedReportIntent);
    assert.equal(grouped.groups.reduce((sum, group) => sum + group.rowCount, 0), filteredTotal);
    const responses = modelCalls.at(-1).messages.filter(item => item.role === 'tool').map(item => JSON.parse(content(item)));
    assert.equal(responses.length, 2);
    assert.ok(responses[0].fields.length);
    assert.equal(grouped.fields, undefined, '同一份报表的字段信息不应重复发送');
    assert.equal(grouped.complete, responses[0].complete);
    assert.equal(grouped.analyzedRows, responses[0].analyzedRows);
    const full = { ...grouped, fields: responses[0].fields };
    console.log('二次报表分析的模型回包字节', Buffer.byteLength(JSON.stringify(full)), '→', Buffer.byteLength(JSON.stringify(grouped)));
    await expect(dataPanel.getByRole('button', { name: '新建聊天' })).toBeEnabled();
    const active = (await invoke(page, 'agent_threads'))[0];
    const turn = (await invoke(page, 'agent_messages', { threadId: active.id })).at(-1);
    const artifacts = turn.activities.filter(item => item.report);
    assert.equal(artifacts.length, 2);
    assert.deepEqual(artifacts[1].report.result.fields, responses[0].fields);
    assert.ok(artifacts[1].report.result.groups.every(group => 'filterValue' in group));
    const bucket = grouped.groups[0];
    await dataPanel.getByRole('button', { name: `筛选地区：${bucket.group}`, exact: true }).last().click();
    await expect(page.locator('main .rd-report-view tbody tr.ant-table-row')).toHaveCount(Math.min(10, bucket.rowCount));
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page.getByText(`共 ${filteredTotal} 条`, { exact: true })).toBeVisible();
    await dataPanel.getByRole('button', { name: '收起 AI 助手' }).click();
    await page.getByRole('button', { name: '重置', exact: true }).click();
    await expect(page.getByText('共 120 条', { exact: true })).toBeVisible();
    await page.evaluate(() => { location.hash = '#files'; });
    console.log('原生报表分析通过：新建菜单识别为订单报表，全量 ' + orders.totalRows + ' 条，金额筛选后 ' + filteredTotal + ' 条并按地区汇总。');
  }
  if (liveKey) {
    const liveModel = process.env.RIGHTDATA_TEST_AGENT_LIVE_MODEL;
    assert.ok(liveUrl && liveModel, '实时测试需要模型地址和模型名');
    await invoke(page, 'ai_settings_save', { input: {
      provider: 'openai-compatible', protocol: 'responses', baseUrl: address + '/live/v1',
      model: liveModel, apiKey: token,
    } });
    await page.getByRole('button', { name: '打开 AI 助手' }).click();
    const livePanel = page.getByRole('complementary', { name: 'AI 助手' });
    const liveTurn = async text => {
      await submit(livePanel, text);
      // Streams can display a fragment well before SQLite commits. Wait for
      // the app's normal turn deadline, without polling the whole history.
      const transcript = livePanel.locator('.rd-agent-transcript');
      await expect(transcript).toContainText(text);
      await expect(transcript).toHaveAttribute('aria-busy', 'false', { timeout: 245_000 });
      if (liveErrors.length) throw new Error(liveErrors.join('\n'));
      const current = (await invoke(page, 'agent_threads'))[0];
      const messages = await invoke(page, 'agent_messages', { threadId: current.id });
      assert.equal(messages.at(-1)?.role, 'assistant');
      assert.equal(messages.at(-2)?.text, text);
      return messages.at(-1);
    };
    await livePanel.getByRole('button', { name: '新建聊天' }).click();
    const greeting = await liveTurn('只回复 RIGHTDATA_LIVE_OK');
    assert.equal(greeting.text.trim(), 'RIGHTDATA_LIVE_OK');
    await expect(livePanel.getByText('RIGHTDATA_LIVE_OK', { exact: true })).toBeVisible();
    assert.equal((await invoke(page, 'agent_threads')).length, oldThreads + (python ? 4 : 2));
    console.log('原生客户端已通过真实 Responses API 的流式对话测试。');
    if (python) {
      const fileReply = await liveTurn('请在文件管理中查找 ' + fixtureName + '，用 Python 按地市汇总金额，回复各市合计。');
      assert.match(fileReply.text, /45[.．]5/);
      assert.match(fileReply.text, /15/);
      assert.ok(fileReply.activities.some(item => item.label === '执行数据分析' && item.status === 'succeeded'));
      console.log('真实模型已通过文件检索 → Python 分组统计的完整联调。');

      await page.evaluate(id => { location.hash = '#resource:' + id; }, orderMenu.id);
      await expect(page.getByText('无线鼠标', { exact: true }).first()).toBeVisible({ timeout: 90_000 });
      await livePanel.getByRole('button', { name: '新建聊天' }).click();
      const reply = await liveTurn(reportIntent);
      assert.match(reply.text, /\b120\b/);
      const results = reply.activities.filter(action => action.report).map(action => action.report.result);
      assert.ok(results.length && results.every(result => result.complete && result.totalRows === 120 && result.fields.length));
      await expect(livePanel.getByText('读取当前报表', { exact: true })).toBeVisible();
      await livePanel.getByRole('button', { name: '筛选地区：华东', exact: true }).first().click();
      await expect(page.getByText('地区 · 华东', { exact: true })).toBeVisible();
      await expect(page.getByText('共 30 条', { exact: true })).toBeVisible();
      console.log('真实模型已完成 120 笔测试订单分析，点击地区结果返回报表并下钻至 30 笔。');
    }
  }
} finally {
  if (usage.requests) console.log('Responses 用量', JSON.stringify(usage));
  if (browser) await browser.close();
  client?.kill();
  model.closeAllConnections();
  model.close();
}
