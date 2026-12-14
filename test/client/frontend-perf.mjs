// Build from client with: node node_modules/vite/bin/vite.js build --outDir ../test/build/frontend-perf/before
// Repeat for after, then run: node ../test/client/frontend-perf.mjs before,after 5
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { preview } from '../../client/node_modules/vite/dist/node/index.js';
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

const phases = (process.argv[2] ?? 'after').split(',');
const repeats = Number(process.argv[3] ?? 3);
assert.ok(phases.every(phase => /^[a-z0-9-]+$/.test(phase)) && Number.isInteger(repeats) && repeats > 0);
const root = fileURLToPath(new URL('../../client/', import.meta.url));
const folder = new URL('../build/frontend-perf/', import.meta.url);
await mkdir(folder, { recursive: true });
process.env.TEMP = process.env.TMP = fileURLToPath(folder);

function workflow(size) {
  const nodes = Array.from({ length: size }, (_, i) => ({
    id: 'n' + i, type: 'workflow', position: { x: (i % 10) * 290, y: Math.floor(i / 10) * 136 },
    data: { kind: i === 0 ? 'start' : i === size - 1 ? 'end' : i === 45 ? 'source' : 'condition',
      label: '节点' + i, config: i === 45 ? { sql: 'SELECT 1 AS total' } : {} },
  }));
  const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'e' + i, source: nodes[i].id, target: id }));
  return { id: 'test', name: '日常汇总', enabled: false, flow: { nodes, edges } };
}

function board(count, type) {
  const fields = ['编号', '地市', '产品', '金额', '日期', '渠道', '数量', '单价'].map(fieldName => ({
    fieldName, labelName: fieldName, isShow: true, dataType: ['金额', '数量', '单价'].includes(fieldName) ? 'DOUBLE' : 'VARCHAR',
    width: 140, align: 'left', showType: '文本', searchType: '无', searchFunc: '精确', canAdd: false, canEdit: false,
  }));
  return {
    editorVersion: 2, enabled: true, filters: [], definitionIds: [],
    widgets: Array.from({ length: count }, (_, i) => ({
      id: 'w' + i, title: '组件' + i, type, measure: '金额', aggregation: 'sum', valueFormat: 'raw',
      source: { datasetId: 'rights-db', connectionId: 'rights-db', table: '权益明细', fields },
      filterQuery: { logic: 'and', rules: [] },
      layouts: {
        lg: { x: i % 3 * 4, y: Math.floor(i / 3) * 4, w: 4, h: 4 },
        md: { x: i % 2 * 4, y: Math.floor(i / 2) * 4, w: 4, h: 4 },
        sm: { x: 0, y: i * 4, w: 4, h: 4 },
      },
    })),
  };
}

async function tasks(session) {
  const { metrics } = await session.send('Performance.getMetrics');
  return metrics.find(metric => metric.name === 'TaskDuration').value * 1000;
}

async function typeSample(page, session, selector) {
  const field = page.locator(selector).first();
  const focusStart = performance.now();
  await field.focus();
  await page.keyboard.press('End');
  const focusMs = Math.round(performance.now() - focusStart);
  await page.waitForTimeout(300);
  const before = await tasks(session);
  const text = 'abcdefghijklmno';
  const start = performance.now();
  await field.pressSequentially(text);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const elapsed = performance.now() - start;
  assert.ok((await field.inputValue()).endsWith(text));
  return { focusMs, typingMs: Math.round(elapsed), typingTaskMs: Math.round(await tasks(session) - before) };
}

async function measure(browser, url, scenario) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', cause => errors.push(cause.message));
    const session = await context.newCDPSession(page);
    await session.send('Performance.enable');
    const startTasks = await tasks(session);
    const control = await installNativeMock(page, { authenticated: scenario !== 'login' });
    const dashboard = control.configs.get('daily-board');
    control.collectorJobs.set('test', workflow(100));
    if (scenario === 'editor' || scenario === 'navigation') dashboard.body = board(12, 'pie');
    if (scenario === 'metrics') {
      dashboard.body = board(12, 'kpi');
      control.requestHandlers = new Map([['/api/v1/resources/daily-board/execute', async request => {
        const i = Number(request.body.widgetId.slice(1));
        await new Promise(resolve => setTimeout(resolve, i === 11 ? 900 : 65));
        return { fields: [{ name: 'value' }], rows: [{ value: 300 + i }], total: 1 };
      }]]);
    }
    const [route, selector] = {
      login: ['overview', '.login-page input[type="password"]'],
      overview: ['overview', '.overview-workspace'],
      navigation: ['overview', '.overview-workspace'],
      flow: ['collector', '.workflow-row-actions'],
      editor: ['dashboards', '.rd-config-name-button'],
      metrics: ['resource:board-menu', '.dashboard-kpi strong'],
      report: ['resource:daily-menu', '.rd-config-runtime .ant-table-tbody tr[data-row-key]'],
    }[scenario];
    await page.addInitScript(({ scenario, selector }) => {
      performance.setResourceTimingBufferSize(1500);
      const tick = () => {
        const element = document.querySelector(selector);
        if (element && (scenario !== 'report' || element.closest('tbody').textContent.includes('贵阳'))) {
          window.firstReady = performance.now();
          const js = performance.getEntriesByType('resource').filter(entry => entry.name.endsWith('.js'));
          window.firstJs = { jsBytes: js.reduce((sum, entry) => sum + entry.decodedBodySize, 0), jsFiles: js.length };
        }
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, { scenario, selector });
    await page.goto(url + '/#' + route, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.firstReady, undefined, { timeout: 15000 });
    const values = await page.evaluate(() => ({ firstMs: Math.round(window.firstReady), ...window.firstJs }));
    values.firstTaskMs = Math.round(await tasks(session) - startTasks);
    if (scenario === 'metrics') {
      await page.waitForFunction(() => document.querySelectorAll('.dashboard-kpi strong').length === 12);
      values.completeMs = await page.evaluate(() => Math.round(performance.now()));
      assert.equal(await page.locator('.dashboard-kpi strong').last().textContent(), '311');
    }
    if (scenario === 'navigation') {
      const visit = async (group, label, selector) => {
        const section = page.getByRole('menuitem', { name: new RegExp(group + '$') });
        if (await section.getAttribute('aria-expanded') !== 'true') await section.click();
        const item = page.getByRole('menuitem', { name: label, exact: true });
        await item.hover();
        await page.waitForTimeout(350);
        const mark = performance.now();
        await item.click();
        await page.locator(selector).first().waitFor({ state: 'visible' });
        return Math.round(performance.now() - mark);
      };
      values.flowClickMs = await visit('数据管理', '流程开发', '.workflow-row-actions');
      values.boardClickMs = await visit('应用配置', '看板管理', '.rd-config-name-button');
      await page.waitForTimeout(650);
      const mark = performance.now();
      await page.locator('.rd-config-name-button').first().click();
      await page.getByRole('button', { name: '预览数据', exact: true }).waitFor();
      values.editorClickMs = Math.round(performance.now() - mark);
      values.returnClickMs = await visit('数据管理', '流程开发', '.workflow-row-actions');
    }
    if (scenario === 'flow') {
      const editStart = performance.now();
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.workflow-node-card').length === 100);
      values.openMs = Math.round(performance.now() - editStart);
      Object.assign(values, await typeSample(page, session, 'input[aria-label="节点名称"]'));
      assert.match(await page.locator('.workflow-node-label').first().textContent(), /abcdefghijklmno$/);
      const start = await tasks(session);
      const point = await page.locator('.react-flow__node[data-id="n44"] .workflow-node-header').boundingBox();
      await page.mouse.move(point.x + 20, point.y + 5);
      await page.mouse.down();
      await page.mouse.move(point.x + 105, point.y + 80, { steps: 25 });
      await page.mouse.up();
      const after = await page.locator('.react-flow__node[data-id="n44"] .workflow-node-header').boundingBox();
      assert.ok(after.x - point.x > 60, 'The drag must actually move the selected node');
      values.dragTaskMs = Math.round(await tasks(session) - start);
      const scriptStart = performance.now();
      await page.locator('.react-flow__node[data-id="n45"] .workflow-node-header').click();
      await page.waitForFunction(() => document.querySelector('.workflow-properties .monaco-editor .view-lines')?.textContent.includes('SELECT'));
      values.scriptMs = Math.round(performance.now() - scriptStart);
      values.scriptReadyMs = await page.evaluate(() => Math.round(performance.now()));
    }
    if (scenario === 'editor') {
      const editStart = performance.now();
      await page.locator('.rd-config-name-button').first().click();
      const previewButton = page.getByRole('button', { name: '预览数据', exact: true });
      await previewButton.waitFor();
      values.openMs = Math.round(performance.now() - editStart);
      const previewStart = performance.now();
      await previewButton.click();
      await page.waitForFunction(() => document.querySelectorAll('.dashboard-chart canvas').length === 12);
      values.previewMs = Math.round(performance.now() - previewStart);
      await page.waitForTimeout(1200);
      Object.assign(values, await typeSample(page, session, '.dashboard-property-form input[maxlength="80"]'));
      const switchStart = performance.now();
      for (const id of ['w1', 'w2', 'w0']) {
        await page.locator('[data-widget-id="' + id + '"] .dashboard-widget-heading').click();
        await page.waitForFunction(id => document.querySelector('.dashboard-widget.is-selected')?.dataset.widgetId === id, id);
      }
      values.switchMs = Math.round(performance.now() - switchStart);
      assert.match(await page.locator('.dashboard-property-form input[maxlength="80"]').first().inputValue(), /abcdefghijklmno$/);
    }
    // Snapshot memory only after all timed interactions, with pending paints
    // settled. CDP measures the JS heap, not total browser or native memory.
    await page.waitForTimeout(900);
    values.settledJsBytes = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(entry => entry.name.endsWith('.js')).reduce((total, entry) => total + entry.decodedBodySize, 0));
    await session.send('HeapProfiler.collectGarbage');
    const heap = await session.send('Runtime.getHeapUsage');
    const dom = await session.send('Memory.getDOMCounters');
    values.heapKiB = Math.round(heap.usedSize / 1024);
    values.domNodes = dom.nodes;
    values.apiCalls = control.requests.filter(request => request.command === 'api_request').map(request => request.path);
    if (scenario === 'metrics') assert.equal(values.apiCalls.filter(path => path.endsWith('/execute')).length, 12);
    assert.deepEqual(errors, []);
    return values;
  } finally { await context.close(); }
}

const servers = new Map();
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const report = { browser: browser.version(), samples: [] };
try {
  for (const [index, phase] of phases.entries()) {
    const server = await preview({ root, configFile: false, build: { outDir: fileURLToPath(new URL(phase + '/', folder)) },
      preview: { port: 14730 + index, host: '127.0.0.1', strictPort: true } });
    servers.set(phase, server);
  }
  for (let round = 0; round < repeats; round++) {
    for (const phase of round % 2 ? [...phases].reverse() : phases) {
      const url = 'http://127.0.0.1:' + servers.get(phase).httpServer.address().port;
      for (const scenario of ['overview', 'flow', 'editor', 'metrics', 'report', 'login', 'navigation']) {
        const sample = { phase, round, scenario, ...await measure(browser, url, scenario) };
        report.samples.push(sample);
        console.log(JSON.stringify(sample));
      }
    }
  }
} finally {
  await writeFile(new URL(phases.join('-') + '.json', folder), JSON.stringify(report, null, 2));
  await browser.close();
  for (const server of servers.values()) await server.close();
}
