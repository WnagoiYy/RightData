import assert from 'node:assert/strict';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';

import { desktop as session, backend, verifyBackend } from './agent-session.mjs';
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${session.port}`);
const created = [];
const page = browser.contexts()[0].pages().find(item => item.url().includes(':1420'));
const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
try {
  assert.ok(page);
  await verifyBackend(invoke);
  await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/, () => {});
  await page.reload({ waitUntil: 'commit' });
  const launch = page.getByRole('button', { name: '打开 AI 助手' });
  const password = page.getByLabel('密码', { exact: true });
  await expect(launch.or(password)).toBeVisible({ timeout: 45_000 });
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(backend.username);
    await password.fill(backend.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(launch).toBeVisible({ timeout: 45_000 });
  const threads = await invoke('agent_threads');
  const thread = threads.find(item => item.title === '分析一下我的订单情况');
  assert.ok(thread, '需先用真实模型完成原生报表分析测试');
  const messages = await invoke('agent_messages', { threadId: thread.id });
  const reports = messages.flatMap(message => (message.activities ?? []).flatMap(activity => activity.report ? [activity.report] : []));
  assert.ok(reports.length);
  await page.evaluate(route => { location.hash = route; }, reports[0].route);
  await expect(page.locator('main').getByText('无线鼠标', { exact: true }).first()).toBeVisible({ timeout: 90_000 });
  await launch.click();
  const panel = page.getByRole('complementary', { name: 'AI 助手' });
  await panel.getByRole('button', { name: '新聊天' }).click();
  await page.getByText(thread.title, { exact: true }).first().click();
  await expect(panel.getByText('读取当前报表', { exact: true })).toBeVisible();

  const save = async (name, time) => {
    await panel.getByRole('button', { name: '保存为流程', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '保存为流程' });
    await dialog.getByLabel('流程名称').fill(name);
    if (time) {
      await dialog.getByRole('switch', { name: '每天定时执行' }).click();
      await dialog.getByLabel('执行时间（北京时间）').fill(time);
    }
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const jobs = await invoke('collector_job_list', { request: { scope: 'local' } });
    const job = jobs.items.find(item => item.name === name);
    assert.ok(job);
    created.push(job.id);
    return job;
  };

  const manual = await save('Agent 手动报表验证 ' + Date.now());
  assert.equal(manual.flow.schedule.enabled, false);
  assert.equal(manual.flow.nodes[1].data.kind, 'report-analysis');
  assert.equal(manual.flow.nodes[1].data.config.applied.resourceId, reports[0].applied.resourceId);
  const outcome = await invoke('collector_run_start', { request: { jobId: manual.id } });
  assert.equal(outcome.state, 'succeeded');
  assert.equal(outcome.outputs['report-analysis'].analyzedRows, 120);
  assert.ok(outcome.outputs['report-analysis'].analyses.some(result => result.groupBy === 'region'));

  const triggerAt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(new Date(Date.now() + 105_000));
  const scheduled = await save('Agent 定时报表验证 ' + Date.now(), triggerAt);
  assert.equal(scheduled.flow.schedule.enabled, true);
  const [hour, minute] = triggerAt.split(':').map(Number);
  assert.equal(scheduled.flow.schedule.expression, `${minute} ${hour} * * *`);
  let run;
  await expect.poll(async () => {
    const logs = await invoke('collector_run_list', { request: { jobId: scheduled.id } });
    run = logs.items[0];
    return run?.state;
  }, { timeout: 185_000, intervals: [1000, 3000] }).toBe('succeeded');
  assert.equal(typeof run.slot, 'number');
  const recorded = run.nodes.find(node => node.nodeId === 'report-analysis').analysis;
  assert.equal(recorded.analyzedRows, 120);
  assert.equal(recorded.complete, true);
  assert.ok(recorded.results.some(result => result.groupBy === 'region' && result.groups.length === 4));
  await invoke('collector_run_pause', { request: { id: scheduled.id } });
  await panel.getByRole('button', { name: '收起 AI 助手' }).click();
  await page.evaluate(() => { location.hash = 'collector-log'; });
  const logRow = page.locator('main').getByRole('row').filter({ hasText: scheduled.name });
  await expect(logRow).toBeVisible();
  await logRow.locator('.ant-table-row-expand-icon').click();
  await expect(page.locator('main').getByText('订单报表 · 已统计 120 / 120 条', { exact: true })).toBeVisible();
  console.log('原生联调通过：从真实模型历史结果保存流程，手动重跑成功，定时器独立触发并写入 120 条订单的分析日志。');
} finally {
  try {
    for (const id of created.reverse()) await invoke('collector_job_delete', { request: { id } });
  } finally {
    await browser.close();
  }
}
