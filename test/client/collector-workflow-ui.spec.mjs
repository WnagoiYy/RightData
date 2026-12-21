import { expect, test } from './cdp-test.mjs';
import { installNativeMock } from './mock-native.mjs';
import { readFile, writeFile } from 'node:fs/promises';

if (process.env.RIGHTDATA_TEST_PRODUCTION_CSP === '1') {
  const config = JSON.parse(await readFile(new URL('../../client/src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  test.beforeEach(async ({ page }) => {
    await page.route('**/*', async route => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'Content-Security-Policy': config.app.security.csp } });
    });
  });
}

test('流程设置从名单选择 DACP 数据源和运行环境', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button', { name: '新建流程' }).click();
  await page.getByRole('button', { name: '流程设置' }).click();
  const settings = page.getByRole('complementary', { name: '节点配置' });
  await settings.getByText('DACP 连接', { exact: true }).click();
  const env = settings.getByRole('combobox', { name: '首选环境' });
  await expect(settings.getByText('生产', { exact: true })).toBeVisible();
  await expect(settings.getByRole('spinbutton', { name: '集市行数上限' })).toHaveValue('100000');
  await env.click();
  await page.locator('.ant-select-dropdown:visible').getByText('开发', { exact: true }).last().click();
  await expect(settings.getByLabel('模式', { exact: true })).toHaveValue('gz999');
  await settings.getByLabel('运行环境', { exact: true }).click();
  const options = page.locator('.ant-select-dropdown:visible .ant-select-item-option-content');
  await expect(options).toHaveText(['METADB', 'METADBS']);
  await options.filter({ hasText: /^METADB$/ }).click();
  await settings.getByLabel('数据源名称', { exact: true }).click();
  await expect(options.locator('code')).toHaveText(['VERTICA_MKT_9Z999_1', 'VERTICA_MKT_GZ999_2', 'VERTICA_MKT_999']);
  await options.filter({ hasText: '省公司集市-省公司2' }).click();
  await settings.getByLabel('团队名', { exact: true }).fill('GROUP_TEST');
  await page.getByRole('button', { name: '保存流程' }).click();
  await expect.poll(() => [...control.collectorJobs.values()][0]?.flow.dacp).toMatchObject({
    dsName: 'VERTICA_MKT_GZ999_2', dsSchema: 'gz999', env: 'dev', runEnv: 'METADB', teamName: 'GROUP_TEST', limit: '100000',
  });
});

test('流程列表的操作在窄窗口保持单行，更多菜单支持键盘', async ({ page }) => {
  const control = await installNativeMock(page);
  control.collectorJobs.set('orders', { id: 'orders', name: '渠道日报入库', enabled: true, flow: {} });
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/#collector');
  const row = page.getByRole('row').filter({ hasText: '渠道日报入库' });
  const buttons = row.locator('.workflow-row-actions button');
  await expect(buttons).toHaveCount(4);
  const positions = await buttons.evaluateAll(items => items.map(item => item.getBoundingClientRect().top));
  expect(new Set(positions).size).toBe(1);
  const edit = row.getByRole('button', { name: '编辑', exact: true });
  await edit.focus();
  await expect(page.getByRole('tooltip', { name: '编辑' })).toBeVisible();
  await row.getByRole('button', { name: '更多操作' }).press('Enter');
  await expect(page.getByRole('menuitem', { name: /复制/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /同步云端/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: /同步云端/ })).toBeHidden();
  await row.getByRole('button', { name: '日志', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '流程日志' })).toBeVisible();
});

test('旧菜单名称兼容，页面打开，折叠布局和边界节点保护', async ({ page }) => {
  const control = await installNativeMock(page);
  control.systemItems = [{ id: 'page:collector', page: 'collector', name: '数据采集', system: true }, { id: 'page:collector-log', page: 'collector-log', name: '采集日志', system: true }];
  control.collectorJobs.set('legacy', { id: 'legacy', name: '旧版空流程', enabled: false, flow: {} });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/#collector');
  await expect(page.getByRole('menuitem', { name: '流程开发', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: '旧版空流程', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /新建流程/ }).click();
  const shell = page.locator('.workflow-canvas-shell');
  await expect(shell).not.toHaveClass(/library-open/);
  await expect(page.getByRole('complementary', { name: '节点配置' })).toContainText('开始');
  await expect(page.getByRole('button', { name: '删除节点' })).toBeDisabled();
  await page.locator('.workflow-node-card').filter({ hasText: '流程入口' }).click();
  await page.keyboard.press('Delete');
  await expect(page.locator('.workflow-node-card')).toHaveCount(4);
  await expect(page.locator('.workflow-viewport-toolbar')).toContainText('3 条连线');
  await page.getByRole('button', { name: '节点库', exact: true }).click();
  await expect(shell).toHaveClass(/library-open/);
  await expect(page.getByRole('complementary', { name: '节点库', exact: true })).toHaveCSS('width', '214px');
  await page.getByRole('button', { name: '收起节点库' }).click();
  const properties = page.getByRole('complementary', { name: '节点配置' });
  await expect(properties).toHaveCSS('width', '326px');
  await expect.poll(() => page.locator('.workflow-canvas-viewport').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(350);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(properties).toHaveCSS('width', '326px');
  await expect.poll(() => properties.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.screenshot({ path: '../test/results/workflow-narrow.png' });
  expect(errors).toEqual([]);
});

test('Python 输入输出、默认环境、放大编辑器和 Cron 持久化', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button', { name: /新建流程/ }).click();
  await page.getByRole('button', { name: '节点库', exact: true }).click();
  await page.getByLabel('搜索节点', { exact: true }).fill('Python 脚本');
  await page.getByRole('button', { name: 'Python 脚本', exact: true }).click();
  const properties = page.getByRole('complementary', { name: '节点配置' });
  await expect(properties.getByText('C:/Python312/python.exe')).toBeVisible();
  await properties.getByRole('button', { name: /添加/ }).first().click();
  await page.getByRole('textbox', { name: '输入变量 1 名称' }).fill('business_date');
  await page.getByRole('combobox', { name: '输入变量 1 值' }).fill('"2026-12-08"');
  await page.getByRole('button', { name: '放大Python 脚本编辑器' }).click();
  await expect(page.getByRole('dialog').locator('.monaco-editor')).toBeVisible();
  await page.getByRole('dialog').locator('.ant-modal-close').click();
  await page.getByRole('button', { name: '流程设置', exact: true }).click();
  await properties.getByRole('switch').click();
  await properties.getByText('每天重试至成功', { exact: true }).click();
  await page.locator('.ant-select-dropdown:visible').getByText('Cron', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Cron 表达式' }).fill('15 9 * * 1-5');
  await page.getByRole('tab', { name: '周', exact: true }).click();
  await expect(properties.getByRole('radio', { name: '范围', exact: true })).toBeChecked();
  await page.getByRole('button', { name: '保存流程' }).click();
  await expect(page.getByText('流程已保存', { exact: true })).toBeVisible();
  const saved = control.requests.findLast(request => request.command === 'collector_job_save');
  expect(saved.flow.schedule.expression).toBe('15 9 * * 1-5');
  const script = saved.flow.nodes.find(node => node.data.kind === 'python');
  expect(script.data.config.inputs).toEqual([{ name: 'business_date', source: '"2026-12-08"', type: 'String' }]);
  expect(script.data.config.runtimeId).toBeUndefined();
  expect(script.data.config.outputs).toEqual([{ name: 'result', type: 'Object' }]);
});

test('注释、整理节点与完整图片保存', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button', { name: /新建流程/ }).click();
  await page.getByRole('button', { name: '添加注释', exact: true }).click();
  await expect(page.locator('.workflow-viewport-toolbar')).toContainText('5 个节点');
  await page.getByRole('button', { name: '整理节点', exact: true }).click();
  await page.getByRole('button', { name: '导出图片', exact: true }).click();
  await expect.poll(() => control.saves.length, { timeout: 25000 }).toBe(1);
  const png = Buffer.from(control.saves[0].bytes);
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  expect(png.readUInt32BE(16)).toBeGreaterThan(1000);
  await writeFile('../test/results/workflow-export.png', png);
  await page.screenshot({ path: '../test/results/workflow-desktop.png' });
});

test('流程列表显示下次执行，日志弹窗展开后维持表格高度', async ({ page }) => {
  const control = await installNativeMock(page);
  const flow = { schedule: { enabled: true, expression: '0 9 * * *' } };
  control.collectorJobs.set('scheduled', { id: 'scheduled', name: '自动日报', enabled: true, flow, nextRunAt: Date.parse('2026-12-11T01:30:00Z') / 1000 });
  control.collectorJobs.set('stopped', { id: 'stopped', name: '停用日报', enabled: false, flow });
  control.collectorJobs.set('manual', { id: 'manual', name: '手动日报', enabled: true, flow: {} });
  control.collectorRuns.push({
    id: 'run', jobId: 'scheduled', name: '自动日报', state: 'running', taskdate: '2026-12-10',
    nodes: Array.from({ length: 24 }, (_, i) => ({ nodeId: String(i), label: `测试节点 ${i + 1}`, state: 'succeeded' })),
  });
  await page.setViewportSize({ width: 1024, height: 680 });
  await page.goto('/#collector');
  const row = page.getByRole('row').filter({ hasText: '自动日报' });
  await expect(row).toContainText('2026/12/11 09:30:00');
  await expect(page.getByRole('row').filter({ hasText: '停用日报' })).toContainText('已停用');
  await expect(page.getByRole('row').filter({ hasText: '手动日报' })).toContainText('手动运行');
  await row.getByRole('button', { name: '日志', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '流程日志' });
  const table = dialog.locator('.workspace-table');
  const tableBody = table.locator('.ant-table-body').first();
  await expect.poll(() => tableBody.evaluate(el => el.clientHeight)).toBeGreaterThan(280);
  const height = await tableBody.evaluate(el => el.clientHeight);
  await dialog.locator('.ant-table-row-expand-icon').first().click();
  await expect(dialog.getByRole('cell', { name: '测试节点 1', exact: true })).toBeInViewport();
  await tableBody.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(dialog.getByRole('cell', { name: '测试节点 24', exact: true })).toBeInViewport();
  await expect(dialog.getByRole('searchbox', { name: '搜索流程日志' })).toBeInViewport();
  expect(await tableBody.evaluate(el => el.clientHeight)).toBe(height);
  await page.setViewportSize({ width: 900, height: 550 });
  await expect.poll(() => tableBody.evaluate(el => el.clientHeight)).toBeLessThan(height);
  expect(await tableBody.evaluate(el => el.clientHeight)).toBeGreaterThan(200);
});

test('流程日志读取实际节点记录，系统 Python 配置可保存', async ({ page }) => {
  const control = await installNativeMock(page);
  control.collectorRuns.push({ id: 'run-1', jobId: 'flow-1', name: '测试日报', state: 'failed', taskdate: '2026-12-08', startedAt: 1796691600, error: '脚本缺少输出：result', nodes: [{ nodeId: 'py', label: '统计计算', state: 'failed', error: '脚本缺少输出：result' }] });
  await page.goto('/#collector-log');
  await expect(page.getByRole('cell', { name: '测试日报', exact: true })).toBeVisible();
  await page.locator('.ant-table-row-expand-icon').first().click();
  await expect(page.getByRole('cell', { name: '统计计算', exact: true })).toBeVisible();
  expect(control.requests.some(item => item.command === 'collector_run_list')).toBe(true);
  await page.locator('.user-button').click();
  await page.getByRole('menuitem', { name: /系统设置$/ }).click();
  await page.getByRole('textbox', { name: '环境路径', exact: true }).fill('C:/Python313/python.exe');
  await page.getByRole('textbox', { name: '环境路径', exact: true }).press('Tab');
  await expect.poll(() => control.pythonPath).toBe('C:/Python313/python.exe');
  await page.keyboard.press('Escape');
  await page.goto('/#collector');
  await page.getByRole('button', { name: /Python 环境/ }).click();
  await page.getByRole('button', { name: '重新验证' }).click();
  await expect(page.getByText('Python 环境验证通过', { exact: true })).toBeVisible();
});

test('流程测试实时高亮并且只在对应节点显示账期和样本', async ({page}) => {
  await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button',{name:/新建流程/}).click();
  const source = page.locator('.workflow-node-card').filter({hasText:'集市数据源'});
  await source.click();
  await expect(page.getByLabel('放大SQL 脚本编辑器')).toBeVisible();
  await page.getByLabel('测试账期').fill('2026-12-08');
  await page.getByRole('button',{name:'测试',exact:true}).click();
  await expect(page.locator('.workflow-test-running')).toContainText('集市数据源');
  await expect(page.locator('.workflow-step-output')).toContainText('贵阳');
  await expect(page.locator('.workflow-step-output')).toContainText('2026-12-08');
  await page.locator('.workflow-node-card').filter({hasText:'写入数据库'}).click();
  await expect(page.locator('.workflow-step-output')).toHaveCount(0);
  await expect(page.getByText('输入数据',{exact:true})).toHaveCount(0);
});

test('四种数据源可从节点库添加并保存各自配置', async ({page}) => {
  const control = await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button',{name:/新建流程/}).click();
  await page.getByRole('button',{name:'节点库',exact:true}).click();
  const library=page.getByRole('complementary',{name:'节点库',exact:true});
  const panel=page.getByRole('complementary',{name:'节点配置'});
  await expect(library.getByText('文件夹匹配')).toHaveCount(0);
  await library.getByRole('button',{name:'系统数据源',exact:true}).click();
  await panel.getByRole('combobox').first().click();
  await page.locator('.ant-select-dropdown:visible').getByText('权益业务库',{exact:true}).click();
  await panel.getByRole('combobox').last().click();
  await panel.getByRole('combobox').last().press('Enter');
  await library.getByRole('button',{name:'表格数据源',exact:true}).click();
  await panel.getByLabel('文件路径',{exact:true}).fill('C:/data/日报.xls');
  await panel.getByLabel('工作表',{exact:true}).fill('明细');
  await library.getByRole('button',{name:'文本数据源',exact:true}).click();
  await panel.getByLabel('文件路径',{exact:true}).fill('C:/data/*.txt');
  await panel.getByRole('combobox',{name:'分隔符'}).fill('|');
  await panel.getByRole('switch',{name:'双引号包裹字段'}).click();
  await panel.getByRole('switch',{name:'去除首尾空白及字段内换行'}).click();
  await library.getByRole('button',{name:'JSON 数据源',exact:true}).click();
  await panel.getByLabel('文件路径',{exact:true}).fill('C:/data/export.json');
  await panel.getByLabel('字段路径').fill('data.items');
  await page.getByRole('button',{name:'保存流程'}).click();
  await expect(page.getByText('流程已保存',{exact:true})).toBeVisible();
  const nodes=control.requests.findLast(request=>request.command==='collector_job_save').flow.nodes;
  const config=kind=>nodes.find(node=>node.data.kind===kind).data.config;
  expect(config('system-source')).toMatchObject({connectionId:'rights-connection',table:'权益明细'});
  expect(config('spreadsheet-source')).toMatchObject({path:'C:/data/日报.xls',sheet:'明细'});
  expect(config('text-source')).toMatchObject({delimiter:'|',quoted:false,trimWhitespace:true});
  expect(config('json-source')).toMatchObject({jsonPath:'data.items'});
});

test('流程列表不读写入数据集，连接迟到和重复选择只取一次表名', async ({ page }) => {
  const control = await installNativeMock(page);
  const connections = '/api/v1/data-connections';
  const tables = '/api/v1/datasets/rights-db/tables';
  const count = path => control.requests.filter(request => request.path === path).length;
  let releaseConnections, releaseTables;
  const connectionGate = new Promise(resolve => { releaseConnections = resolve; });
  const tableGate = new Promise(resolve => { releaseTables = resolve; });
  control.requestHandlers = new Map([
    [connections, async () => { await connectionGate; return { items: [{ id: 'rights-connection', name: '权益业务库', datasetId: 'rights-db' }] }; }],
    [tables, async () => { await tableGate; return { tables: ['权益明细'] }; }],
  ]);
  const nodes = ['start', 'system-source', 'end'].map((kind, i) => ({
    id: kind, type: 'workflow', position: { x: i * 280, y: 60 },
    data: { kind, label: ['开始', '读取权益', '结束'][i], config: i === 1 ? { connectionId: 'rights-connection' } : {} },
  }));
  control.collectorJobs.set('delayed', { id: 'delayed', name: '连接慢响应', enabled: false, flow: { nodes, edges: [] } });
  try {
    await page.goto('/#collector');
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const node = page.locator('.react-flow__node[data-id="system-source"] .workflow-node-header');
    await node.click();
    await expect(page.getByLabel('数据表', { exact: true })).toBeVisible();
    expect(count('/api/v1/datasets')).toBe(0);
    expect(count(tables)).toBe(0);
    releaseConnections();
    await expect.poll(() => count(tables)).toBe(1);
    await node.click();
    await page.getByLabel('数据表', { exact: true }).click();
    releaseTables();
    await expect(page.locator('.ant-select-dropdown:visible .ant-select-item-option-content')).toHaveText(['权益明细']);
    expect(count(tables)).toBe(1);
    expect(count(connections)).toBe(1);
  } finally {
    releaseConnections();
    releaseTables();
  }
});

test('编辑后通过连线插入节点，菜单支持键盘开关并沿用最新草稿', async ({ page }) => {
  await installNativeMock(page);
  await page.goto('/#collector');
  await page.getByRole('button', { name: '新建流程' }).click();
  const label = page.getByLabel('节点名称', { exact: true });
  await label.fill('日常汇总入口');
  const insert = page.getByRole('button', { name: '插入节点', exact: true });
  await expect(insert).toHaveCount(1);
  await insert.focus();
  await insert.press('Enter');
  const condition = page.getByRole('menuitem', { name: /条件判断/ });
  await expect(condition).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(condition).toBeHidden();
  await insert.click();
  await condition.click();
  await expect(page.locator('.workflow-node-card')).toHaveCount(5);
  await expect(page.locator('.workflow-node-label').filter({ hasText: '日常汇总入口' })).toHaveCount(1);
  await expect(label).toHaveValue('条件判断');
  await expect(page.locator('.react-flow__edge')).toHaveCount(4);
  await expect(insert).toHaveCount(2);
});

test('打开含脚本的草稿后后台准备编辑器，选择脚本时复用', async ({ page }) => {
  const control = await installNativeMock(page);
  const nodes = ['start', 'sql', 'end'].map((kind, i) => ({
    id: kind, type: 'workflow', position: { x: i * 280, y: 60 },
    data: { kind, label: ['开始', '读取明细', '结束'][i], config: i === 1 ? { sql: 'SELECT 42' } : {} },
  }));
  control.collectorJobs.set('sql', { id: 'sql', name: '脚本流程', enabled: false, flow: { nodes, edges: [] } });
  const modules = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/\/monaco(?:-[^/]+\.js|\.ts)$/.test(path) && !path.includes('worker')) modules.push(path);
  });
  await page.goto('/#collector');
  const edit = page.getByRole('button', { name: '编辑', exact: true });
  await expect(edit).toBeVisible();
  expect(modules).toHaveLength(0);
  await Promise.all([
    page.waitForRequest(request => /\/monaco(?:-[^/]+\.js|\.ts)$/.test(new URL(request.url()).pathname)),
    edit.click(),
  ]);
  await expect(page.getByLabel('节点名称', { exact: true })).toHaveValue('开始');
  expect(modules.length).toBeGreaterThan(0);
  await expect(page.locator('.monaco-editor')).toHaveCount(0);
  await page.locator('.react-flow__node[data-id="sql"] .workflow-node-header').click();
  await expect(page.locator('.workflow-properties .monaco-editor .view-lines')).toContainText('SELECT');
  expect(new Set(modules).size).toBe(modules.length);
});

test('日期变量在 SQL、放大脚本和文件路径按光标插入，保存模板时保留占位符', async ({page}) => {
  const control = await installNativeMock(page);
  await page.goto('/#collector');
  const click = label => page.getByRole('button', {name:label,exact:true}).click();
  const pick = async (label,key) => {
    await click('插入'+label+'日期变量');
    const search = page.getByLabel('搜索日期变量',{exact:true});
    await search.fill(key);
    await search.press('Enter');
    await expect(search).toBeHidden();
  };
  await click('新建流程');
  await page.locator('.workflow-node-label').filter({hasText:'集市数据源'}).click();
  const panel = page.getByRole('complementary',{name:'节点配置'});
  await panel.locator('.monaco-editor').click();
  await page.keyboard.insertText("SELECT '' AS d");
  await page.keyboard.press('Home');
  for(let i=0;i<8;i++) await page.keyboard.press('ArrowRight');
  await pick('SQL 脚本','taskid');
  await expect(panel.locator('.view-lines')).toContainText('$'+'{taskid}');
  await click('插入节点');
  await page.getByRole('menuitem',{name:/Python 脚本/}).click();
  await click('放大Python 脚本编辑器');
  const modal = page.getByRole('dialog');
  await modal.locator('.monaco-editor').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('# 账期 \n');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('End');
  await pick('Python 脚本','pdtaskid');
  await expect(modal.locator('.view-lines')).toContainText('$'+'{pdtaskid}');
  await modal.locator('.ant-modal-close').click();
  await page.locator('.workflow-node-label').filter({hasText:'写入数据库'}).click();
  await click('切换节点类型');
  await page.getByRole('menuitem',{name:/写入 Excel/}).click();
  const file = panel.getByLabel('输出文件',{exact:true});
  await file.fill('D:/out/.xlsx');
  await file.evaluate(el=>el.setSelectionRange(7,7));
  await pick('输出文件','taskdate');
  await expect(file).toHaveValue('D:/out/$'+'{taskdate}.xlsx');
  await click('保存流程');
  await expect.poll(()=>control.collectorJobs.size).toBe(1);
  const flow = [...control.collectorJobs.values()][0].flow;
  const config = kind => flow.nodes.find(node=>node.data.kind===kind).data.config;
  expect(config('source')).toEqual({sql:"SELECT '$"+"{taskid}' AS d"});
  expect(config('python').script).toContain('# 账期 $'+'{pdtaskid}');
  expect(config('excel-write').outputPath).toBe('D:/out/$'+'{taskdate}.xlsx');
});
