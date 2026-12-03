import { expect, test } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';
import { fileURLToPath } from 'node:url';

test('旧通报本地图表脚本在沙箱内加载并绘图', async ({ page }) => {
  const control = await installNativeMock(page);
  control.configs.get('daily-bulletin').body.html = '<script src="./vendor/rdp-runtime.js"></script><script src="./vendor/echarts.min.js"></script><script src="./vendor/chart.umd.min.js"></script><div id="ec" style="width:300px;height:200px"></div><div style="width:300px;height:200px"><canvas id="chart"></canvas></div><p id="ready"></p><script>RDP.ready(function(){echarts.init(document.getElementById("ec")).setOption({xAxis:{data:["A"]},yAxis:{},series:[{type:"bar",data:[10]}]});new Chart(document.getElementById("chart"),{type:"bar",data:{labels:["A"],datasets:[{data:[10]}]},options:{animation:false}});document.getElementById("ready").textContent="已绘图"})</script>';
  await page.goto('/#resource:bulletin-menu');
  const frame = page.frameLocator('iframe[title="通报内容"]');
  await expect(frame.locator('#ready')).toHaveText('已绘图');
  await expect(frame.locator('#ec canvas')).toBeVisible();
  await expect(frame.locator('#chart')).toBeVisible();
});

test('通报主内容区配置具名数据源、日期参数与分栏预览', async ({ page }) => {
  const control = await installNativeMock(page);
  await page.goto('/#bulletins');
  await page.getByRole('button', { name: '新增通报', exact: true }).click();
  const editor = page.getByRole('region', { name: '通报编辑', exact: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await editor.getByRole('button', { name: '数据源', exact: true }).click();
  const sourceDialog = page.getByRole('dialog', { name: '通报数据源', exact: true });
  await sourceDialog.getByRole('button', { name: '添加数据源', exact: true }).click();
  await sourceDialog.getByLabel('数据库连接', { exact: true }).click();
  await page.getByText('权益业务库', { exact: true }).click();
  await sourceDialog.getByLabel('数据表', { exact: true }).click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: '权益明细' }).click();
  await sourceDialog.getByRole('button', { name: '添加字段', exact: true }).click();
  await sourceDialog.getByRole('button', { name: '测试数据源', exact: true }).click();
  await expect(sourceDialog.getByRole('cell', { name: '9007199254740993', exact: true })).toBeVisible();
  expect(control.requests.filter(item => item.path === '/api/v1/resources/preview').at(-1).body.sourceKey).toBe('source1');
  await sourceDialog.getByRole('button', { name: '完成', exact: true }).click();
  await editor.getByRole('button', { name: '参数', exact: true }).click();
  const parameterDialog = page.getByRole('dialog', { name: '通报参数', exact: true });
  await parameterDialog.getByRole('button', { name: '添加参数', exact: true }).click();
  await parameterDialog.getByLabel('参数类型', { exact: true }).click();
  await page.getByText('日期范围', { exact: true }).click();
  await parameterDialog.getByRole('button', { name: '完成', exact: true }).click();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => [...control.configs.values()].find(item => item.name === '新建通报')?.version).toBe(1);
  const saved = [...control.configs.values()].find(item => item.name === '新建通报');
  expect(saved.body.dataSources[0].visualQuery.table).toBe('权益明细');
  expect(saved.body.parameters[0].type).toBe('dateRange');
  await expect(editor.getByLabel('通报 HTML 源码')).toBeVisible();
  await expect(editor.locator('.ant-splitter-bar')).toHaveCount(1);
  await page.screenshot({ path: fileURLToPath(new URL('../results/bulletin-migration-editor.png', import.meta.url)) });
});

test('旧 RDP 模板与参数桥接支持具名查询，拒绝未绑定来源', async ({ page }) => {
  const control = await installNativeMock(page);
  const bulletin = control.configs.get('daily-bulletin');
  bulletin.body = { ...bulletin.body, parameters: [{ key: 'city', label: '地市', type: 'text', defaultValue: '贵阳' }], dataSources: [{ key: 'sales', datasetId: 'rights-db', mode: 'sql', sql: 'SELECT 1', autoRun: true }], html: `<p id="template">{{ params.city }}</p><p id="rows"></p><p id="blocked"></p><script>RDP.ready(function(){RDP.query('sales').then(function(r){document.getElementById('rows').textContent=String(r.rows.length)});RDP.query('unbound').catch(function(e){document.getElementById('blocked').textContent=e.message});});RDP.onParamsChange(function(p){RDP.refresh('sales')});</script>` };
  await page.goto('/#bulletins');
  await page.locator('.rd-config-name-button').filter({ hasText: '权益日报' }).click();
  const frame = page.frameLocator('iframe[title="通报编辑预览"]');
  await expect(frame.locator('#template')).toHaveText('贵阳');
  await expect(frame.locator('#rows')).toHaveText(String(control.rows.length));
  await expect(frame.locator('#blocked')).toHaveText('数据源未绑定到此通报');
  expect(control.requests.filter(item => item.body?.sourceKey === 'unbound')).toHaveLength(0);
  await page.locator('.rd-bulletin-editor .rd-config-param').filter({ hasText: '地市' }).getByRole('textbox').fill('遵义');
  await expect(frame.locator('#template')).toHaveText('遵义');
  await expect.poll(() => control.requests.filter(item => item.body?.sourceKey === 'sales').at(-1)?.body.params.city).toBe('遵义');
});
