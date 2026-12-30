import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
test('数据开发支持本地 SQL、十日补数及图标操作', async ({ page }) => {
  const control = await installNativeMock(page);
  const calls = [];
  control.development = (q) => {
    calls.push(q);
    if (q.action === 'list')
      return [
        {
          id: 'a',
          name: '每日订单',
          mode: 'partition',
          schedule: { enabled: false, dateOffsetDays: -1 },
          sources: [],
          table: 'orders',
          days: 10,
          sql: 'select 1',
        },
      ];
    if (q.action === 'logs' || q.action === 'run') return [];
    if (q.action === 'check')
      return q.job.sources[0].checkSql.includes('SELECT 0;')
        ? { ready: false, reason: '订单明细 · 第 1 条前置检查未通过，等待数据就绪' }
        : { ready: true, count: 2 };
    if (q.action === 'preview') return { columns: ['编号','op_time','创建时间'], rows: [{ 编号: '00123', op_time: 20261220, 创建时间: '20261220153045' }] };
    if (q.action === 'components') return { version: '2.0.1', loaded: ['excel'], path: 'components' };
    return {};
  };
  await page.goto('/#development');
  const button = (name) =>
    page.getByRole('button', { name, exact: !['新建任务', '测试查询'].includes(name) }).first();
  await expect(button('补数')).toBeVisible();
  await expect(button('补数')).toHaveText('');
  await page.setViewportSize({ width: 1180, height: 720 });
  await expect(button('补数')).toBeInViewport();
  await expect(button('更多')).toBeInViewport();
  await page.screenshot({ path: 'test/results/development-list.png' });
  await button('补数').click();
  await button('开始补数').click();
  await expect.poll(() => calls.find((q) => q.action === 'run')).toBeTruthy();
  const run = calls.find((q) => q.action === 'run');
  const day = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6));
  expect(day(run.end) - day(run.start)).toBe(9 * 86400000);
  expect(run.force).toBe(false);
  await page.getByRole('button', { name: /关\s*闭/ }).last().click();
  await button('更多').click();
  await page.getByRole('menuitem', { name: '删除' }).click();
  await expect(page.getByRole('dialog').getByText('删除本机任务？已入库数据将保留。').last()).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: /取\s*消/ }).click();
  await button('新建任务').click();
  await button('添加DACP').click();
  await expect(page.getByText('同步规则')).toBeInViewport();
  await expect(page.getByLabel('数据源类型')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: '定时执行' })).toBeChecked();
  await expect(page.locator('.dev-test button')).toHaveCount(2);
  await expect(page.locator('.dev-test')).toHaveText(['', '']);
  await expect(page.locator('.dev-sql:not(.dev-check)')).toHaveCSS('padding-top', '0px');
  await expect(page.getByText('插入账期')).toHaveCount(0);
  await expect(page.locator('.dev-check')).toHaveCSS('height', '131px');
  await expect(page.locator('.dev-check .view-lines .view-line')).toHaveCount(4);
  await button('测试前置检查').click();
  await expect(page.getByText('已通过 2 条前置检查')).toBeVisible();
  const check = calls.find((q) => q.action === 'check').job.sources[0];
  const examples = check.checkSql.split('\n').slice(1);
  expect(examples).toHaveLength(3);
  for (const line of examples) expect(line).toMatch(/^-- SELECT EXISTS \(SELECT 1 FROM .+ LIMIT 1\) AS \w+;$/);
  expect(check.checkSql).toContain("FROM gz999.brk_d_psn_base_d WHERE op_time = '${taskid}' LIMIT 1");
  expect(check.checkSql).toContain("FROM gz999.int_10059_d WHERE op_time = '${taskid}' LIMIT 1");
  expect(check.checkSql).toContain("创建时间 >= DATE '${taskdate}' AND 创建时间 < DATE '${taskdate}' + 1");
  expect(check.checkSql.split('\n').every(line => !line || line.startsWith('--'))).toBe(true);
  expect(check.sql).toContain('东方航空');
  await page.locator('.dev-tab-name').first().dblclick();
  await page.getByLabel('数据源名称').fill('订单明细');
  await page.getByLabel('数据源名称').press('Enter');
  await expect(page.getByRole('tab', { name: /订单明细/ })).toBeVisible();
  const collection = page.locator('.dev-sql:not(.dev-check) .monaco-editor');
  await collection.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText("SELECT '" + 'x'.repeat(300) + "' AS note\nFROM orders");
  await expect(collection.locator('.view-lines .view-line')).toHaveCount(2);
  await expect(collection.locator('.editor-scrollable > .scrollbar.horizontal > .slider')).toBeVisible();
  const checks = page.locator('.dev-check .monaco-editor');
  await checks.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('SELECT 0;');
  await button('测试前置检查').click();
  await expect(page.getByText('订单明细 · 第 1 条前置检查未通过，等待数据就绪')).toBeVisible();
  await checks.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('SELECT 1; SELECT TRUE;');
  const previews = () => calls.filter((q) => q.action === 'preview');
  await button('测试查询').click();
  await expect(page.getByText('00123')).toBeVisible();
  expect(previews()[0].listagg).toBe(false);
  expect(previews()[0].job.sources[0].checkSql).toBe('SELECT 1; SELECT TRUE;');
  await button('测试 LISTAGG 查询').click();
  await expect.poll(() => previews().length).toBe(2);
  expect(previews()[1].listagg).toBe(true);
  const add = async (name) => {
    await button('新增数据源').click();
    await page.getByRole('menuitem', { name }).click();
  };
  await add('文件直传');
  await expect(page.locator('.dev-check')).toHaveCount(0);
  await expect(button('测试查询')).toHaveCount(0);
  await button('解析测试').click();
  await expect(page.getByText('00123')).toBeVisible();
  expect(previews()[2].job.sources[0].type).toBe('file');
  await expect(page.locator('.dev-preview')).toContainText('2026-12-20 15:30:45');
  await expect(page.locator('.dev-preview').getByText('2026-12-20',{exact:true})).toBeVisible();
  await add('本地 SQL');
  await button('预览结果').click();
  await expect(page.getByText('00123')).toBeVisible();
  const local = previews()[3].job.sources[0];
  expect(local.type).toBe('sql');
  expect(local.checkSql).toContain("glob('D:/data/${taskid}.csv')");
  expect(local.checkSql).toContain('*.csv');
  expect(local.sql).toContain('read_xlsx');
  expect(local.sql).toContain('read_csv');
  await page.locator('.monaco-editor').first().waitFor();
  await page.screenshot({ path: 'test/results/development-editor.png' });
  await expect(page.locator('.dev-split .ant-tabs-card')).toHaveCount(0);
  await expect(page.locator('.dev-split .ant-tabs-ink-bar')).toBeVisible();
  await page.getByRole('button', { name: '移除文件直传' }).click();
  await expect(page.getByRole('tab')).toHaveCount(2);
  await page.locator('.dev-tab-name').first().click();
  await expect(button('测试 LISTAGG 查询')).toBeVisible();
  await page.screenshot({ path: 'test/results/development-dacp.png' });
});

test('头像展示运行组件，未授权时不下载', async ({ page }) => {
  const control = await installNativeMock(page);
  control.development = ({ action }) =>
    action === 'components'
      ? { version: '2.0.1', loaded: ['excel.duckdb_extension'], path: 'components' }
      : [];
  await page.goto('/#development');
  await page.getByRole('button', { name: /联调管理员/ }).click();
  await page.getByText('运行组件', { exact: true }).first().click();
  await expect(page.getByText(/excel.duckdb_extension/)).toBeVisible();
  control.systemItems = [{ id: 'page:overview', page: 'overview', name: '系统概览', system: true }];
  control.requests.length = 0;
  await page.goto('/#overview');
  await page.reload();
  await page.getByRole('button', { name: /联调管理员/ }).click();
  await expect(page.getByText('运行组件', { exact: true })).toHaveCount(0);
  expect(
    control.requests.filter((r) => r.command === 'development_command' && r.action === 'components'),
  ).toHaveLength(0);
});

test('账期从目标表选列，日期自动匹配，整数可以选月', async ({ page }) => {
  const control = await installNativeMock(page);
  const calls = [];
  control.development = (q) => {
    calls.push(q);
    if (q.action === 'preview') return { columns: ['订单号'], rows: [{ 订单号: 1 }] };
    return [];
  };
  control.requestHandlers = new Map([
    ['/api/v1/datasets/rights-db/tables', () => ({ tables: ['orders', 'sales'] })],
    [
      '/api/v1/datasets/rights-db/tables/orders/schema',
      () => ({
        fields: [
          { name: 'stat_date', dataType: 'DATE' },
          { name: 'month_id', dataType: 'INTEGER' },
          { name: '周期', dataType: 'VARCHAR' },
        ],
      }),
    ],
  ]);
  await page.goto('/#development');
  await page.getByRole('button', { name: /新建任务/ }).click();
  await page.getByRole('button', { name: '添加DACP' }).click();
  const choose = async (label, value) => {
    await page.getByLabel(label, { exact: true }).click();
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option')
      .filter({ hasText: value })
      .first()
      .click();
  };
  await choose('目标数据库', '权益业务库');
  const taskName = page.getByLabel('任务名称', { exact: true });
  await choose('目标表', 'orders');
  await expect(taskName).toHaveValue('orders');
  await taskName.fill('自定义订单');
  await choose('目标表', 'sales');
  await expect(taskName).toHaveValue('自定义订单');
  await taskName.fill('   ');
  await choose('目标表', 'orders');
  await expect(taskName).toHaveValue('orders');
  const rules = page.locator('.dev-rules');
  await expect(rules).toContainText('stat_date · DATE');
  await expect(rules).toContainText('YYYY-MM-DD');
  await expect(page.getByLabel('账期格式', { exact: true })).toBeDisabled();
  await choose('账期字段', 'month_id');
  await expect(rules).toContainText('YYYYMMDD');
  await choose('账期格式', /^YYYYMM$/);
  await page.getByLabel('自动填入账期', { exact: true }).click();
  await page.getByRole('button', { name: '测试查询', exact: true }).click();
  await expect(page.getByText('字段数量与目标表不一致')).toBeVisible();
  await expect(page.getByText('测试结果 1 列，预计写入 2 列，目标表「orders」3 列。')).toBeVisible();
  const mapped = page.locator('.dev-grid label').filter({hasText:'订单号'}).locator('input');
  await expect(mapped).toHaveValue('stat_date');
  await expect(mapped).not.toBeEditable();
  await expect(page.getByRole('switch', { name: '手动映射' })).toHaveCount(0);
  await page.getByLabel('任务名称', { exact: true }).fill('订单月报');
  await page.getByRole('button', { name: /保\s*存/ }).click();
  await expect
    .poll(() => calls.find((q) => q.action === 'save')?.job)
    .toMatchObject({
      table: 'orders',
      periodField: 'month_id',
      periodFormat: 'month',
      addPeriod: true,
      schedule: { enabled: true },
    });
});

test('月账期手动补数按月选择并提交月末日期', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2024-03-15T04:00:00Z'));
  const control = await installNativeMock(page);
  const runs = [];
  control.development = (q) => {
    if (q.action === 'list')
      return [{
        id: 'monthly', name: '月度订单', mode: 'partition', periodFormat: 'month',
        schedule: { enabled: false, dateOffsetDays: -1 }, sources: [], table: 'orders', days: 10, sql: 'select 1',
      }];
    if (q.action === 'run') runs.push(q);
    return [];
  };
  await page.goto('/#development');
  const open = page.getByRole('button', { name: '补数', exact: true });
  const dialog = page.getByRole('dialog');
  const submit = dialog.getByRole('button', { name: '开始补数' });
  await open.click();
  await expect(dialog.locator('input').first()).toHaveValue('2024-02');
  await expect(dialog.locator('input').last()).toHaveValue('2024-02');
  await submit.click();
  await expect.poll(() => runs[0]).toMatchObject({ manual: true, force: false, start: '20240229', end: '20240229' });
  await dialog.getByRole('button',{name:/关\s*闭/}).last().click();
  await expect(dialog).toBeHidden();
  await open.click();
  await dialog.locator('input').first().click();
  const month = (date) => page.locator('.ant-picker-month-panel:visible td[title="' + date + '"]').first();
  await month('2024-01').click({timeout:5000});
  await month('2024-04').click({timeout:5000});
  await submit.click();
  await expect.poll(() => runs[1]).toMatchObject({ start: '20240131', end: '20240430' });
});

test('补数在居中弹窗显示日志，主动执行仍可停止', async ({page}) => {
  const control = await installNativeMock(page);
  let finish;
  let stopped = false;
  const record = {day:'20261220',state:'succeeded',rows:36,error:'',ms:1200};
  control.development = q => {
    if (q.action === 'list') return [{id:'d',name:'日报',mode:'partition',table:'orders',days:1,
      schedule:{enabled:false,dateOffsetDays:-1},sources:[],sql:'select 1'}];
    if (q.action === 'run') return new Promise(resolve => {finish = resolve});
    if (q.action === 'cancel') {stopped = true; finish([]);}
    return [];
  };
  await page.goto('/#development');
  await page.getByRole('button',{name:'补数',exact:true}).click();
  await page.getByRole('button',{name:'开始补数'}).click();
  await expect(page.getByRole('dialog').getByRole('log')).toBeVisible();
  await expect(page.locator('.ant-notification-notice')).toHaveCount(0);
  const log = page.getByRole('log',{name:'采集日志'});
  await expect(log).toHaveCount(1);
  await page.evaluate(row => window.emitDevelopmentProgress(row),record);
  await expect(log).toContainText('成功 36 行');
  finish([record]);
  await expect(page.getByText(/完成 1 个账期/)).toBeVisible();
  await page.getByRole('dialog').getByRole('button',{name:/关\s*闭/}).last().click();
  await page.getByRole('button',{name:'执行',exact:true}).click();
  await expect(page.getByText(/完成 1 个账期/)).toBeHidden();
  await expect(log).toHaveCount(1);
  await expect(log).toContainText('准备采集');
  await page.evaluate(() => window.emitDevelopmentProgress({day:'20261221',stage:'正在采集 · 订单'}));
  await expect(log).toContainText('20261221 · 正在采集 · 订单');
  await page.getByRole('button',{name:/停\s*止/}).click();
  await expect.poll(() => stopped).toBe(true);
});

test('批量补数按日月账期串行执行，停止后跳过剩余任务', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2024-03-15T04:00:00Z'));
  const control = await installNativeMock(page);
  const runs = [];
  let finish;
  control.development = q => {
    if (q.action === 'list') return ['日报', '月报', '覆盖'].map((name, i) => ({
      id: String(i), name, mode: i === 2 ? 'replace' : 'partition', periodFormat: i === 1 ? 'month' : 'day',
      table: 'orders' + i, days: 2, schedule: { enabled: false, dateOffsetDays: -1 }, sources: [], sql: 'select 1',
    }));
    if (q.action === 'run') {
      runs.push(q);
      return new Promise(resolve => { finish = resolve; });
    }
    if (q.action === 'cancel') finish([]);
    return [];
  };
  await page.goto('/#development');
  const batch = page.getByRole('button', { name: '批量补数' });
  await expect(batch).toBeDisabled();
  await page.locator('thead input[type=checkbox]').first().check();
  await batch.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('整表覆盖 orders2');
  await dialog.getByRole('button', { name: '开始补数' }).click();
  await expect.poll(() => runs[0]).toMatchObject({ id: '0', start: '20240313', end: '20240314', manual: true });
  expect(runs).toHaveLength(1);
  finish([{ day: '20240313', state: 'failed', error: '来源异常', ms: 300 }]);
  await expect.poll(() => runs[1]).toMatchObject({ id: '1', start: '20240229', end: '20240229' });
  await expect(dialog).toContainText('来源异常');
  await expect(dialog).toContainText('2/3 · 月报');
  await dialog.getByRole('button', { name: /停\s*止/ }).click();
  await expect(dialog).toContainText('已停止补数');
  expect(runs).toHaveLength(2);
});

test('任务监控切换今日记录和等待调度，只停止当前运行实例', async ({ page }) => {
  const control = await installNativeMock(page);
  const job = { id: 'q', name: '电渠日报', table: 'order_daily', at: 1797811800 };
  let running = { ...job, runId: 'instance-1', origin: '定时执行', day: '20261220', stage: '正在采集 · 线上订单' };
  let canceled;
  control.development = q => {
    if (q.action === 'monitor') {
      if (q.tab === 'logs') return { running, logs: [{ ...job, day: '20261219', state: 'succeeded', rows: 377, ms: 710 }] };
      if (q.tab === 'waiting') return { running, waiting: [{ ...job, name: '待采集月报', due: true }] };
      return { running };
    }
    if (q.action === 'cancel') { canceled = q.runId; running = null; }
    return [];
  };
  await page.goto('/#development');
  await page.getByRole('button', { name: '任务监控' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('正在采集 · 线上订单');
  await expect(dialog).toContainText('定时执行');
  await page.setViewportSize({ width: 1050, height: 680 });
  await expect(dialog.getByRole('button', { name: /停\s*止/ })).toBeInViewport();
  await page.screenshot({ path: '../test/results/development-monitor.png' });
  await dialog.getByText('今日记录').click();
  await expect(dialog).toContainText('377');
  await dialog.getByText('等待调度').click();
  await expect(dialog).toContainText('待采集月报');
  await expect(dialog).toContainText('等待调用');
  await dialog.getByText('正在运行', { exact: true }).click();
  await dialog.getByRole('button', { name: /停\s*止/ }).click();
  await expect.poll(() => canceled).toBe('instance-1');
  await expect(dialog).toContainText('当前没有正在运行的采集任务');
});

test('仅建表识别日期时间，已有表按列顺序转换', async ({ page }) => {
  const control = await installNativeMock(page);
  const columns = ['op_time','创建时间','用户编号','月份'];
  control.development = q => q.action === 'preview' ? {
    columns, rows: [{ op_time: 20261220, 创建时间: '20261220153045', 用户编号: 20261220, 月份: 202612 }],
  } : q.action === 'prepare_import' ? { columns, rowCount:1, rows:[[20261220,'20261220153045',20261220,202612]] } : [];
  const schema = ['BIGINT','TIMESTAMP','DATE','VARCHAR'].map((dataType,i) => ({ name: '目标'+i, dataType }));
  control.requestHandlers = new Map([
    ['/api/v1/datasets/rights-db/tables', () => ({ tables: ['old_table'] })],
    ['/api/v1/datasets/rights-db/tables/old_table/schema', () => ({fields:schema})],
  ]);
  await page.goto('/#development');
  await page.getByRole('button', { name: /新建任务/ }).click();
  await page.getByRole('button', { name: '添加DACP' }).click();
  await page.getByLabel('目标数据库', {exact:true}).click();
  await page.locator('.ant-select-item-option:visible').filter({hasText:'权益业务库'}).first().click();
  const table = page.getByLabel('目标表',{exact:true});
  await table.click();
  await page.locator('.ant-select-item-option:visible').filter({hasText:'old_table'}).first().click();
  await page.getByRole('button',{name:'测试查询',exact:true}).click();
  const row = page.locator('.dev-preview .ant-table-row').first();
  await expect(row.locator('td').first()).toHaveText('20261220');
  await expect(row.locator('td').nth(2)).toHaveText('2026-12-20');
  await table.fill('new_orders');
  await table.press('Escape');
  await page.getByRole('button',{name:'新建表导入'}).click();
  await page.getByRole('button',{name:'仅建表'}).click();
  await expect.poll(() => control.requests.find(r => r.path?.endsWith('/schema:mutate'))?.body.fields.map(f=>f.dataType))
    .toEqual(['DATE','TIMESTAMP','BIGINT','BIGINT']);
});

test('最近账期区分空结果、执行异常、成功和未执行', async ({ page }) => {
  const control = await installNativeMock(page);
  const logs = [
    { state: 'failed', error: '脚本返回 0 行', emptyResult: true },
    { state: 'failed', error: '查询超时' },
    { state: 'succeeded', rows: 8 },
    { state: 'succeeded', rows: 0 },
  ].map((entry, i) => ({
    task: 'daily', rows: 0, at: Math.floor(Date.now() / 1000),
    day: new Date(Date.now() + 8 * 3600000 - (i + 1) * 86400000).toISOString().slice(0, 10).replaceAll('-', ''),
    ...entry,
  }));
  control.development = q => {
    if (q.action === 'list') return [{ id: 'daily', name: '账期', table: 'daily', mode: 'partition',
      schedule: { enabled: false, dateOffsetDays: -1 }, days: 10, sources: [] }];
    if (q.action === 'logs') return logs;
    return {};
  };
  await page.goto('/#development');
  const cells = page.locator('.dev-days button');
  await expect(cells.nth(9)).toHaveCSS('background-color', 'rgb(233, 171, 61)');
  await expect(cells.nth(8)).toHaveCSS('background-color', 'rgb(241, 108, 99)');
  await expect(cells.nth(7)).toHaveCSS('background-color', 'rgb(88, 181, 132)');
  await expect(cells.nth(6)).toHaveAttribute('data-state', 'empty');
  await expect(cells.nth(5)).toHaveAttribute('data-state', '');
});
