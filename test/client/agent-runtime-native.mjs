// Run against the isolated native client created by start-native-client.ps1.
// --baseline records the old behavior without requiring the new loop guard.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';

import { desktop, backend, verifyBackend } from './agent-session.mjs';
const baseline = process.argv.includes('--baseline');
const loop = '反复查询不存在的流程模板';
const limit = '查询不同的流程直到达到调用上限';
const recover = '调整查询参数后继续查表';
const stream = '逐段生成分析摘要';
const oversize = '处理过大的页面结果';
const cancel = '取消正在等待确认的操作';
const question = '等待补充必要信息';
const chunks = Array.from({ length: 160 }, (_, i) => '第' + (i + 1) + '项，');
const totals = new Map();
const content = message => Array.isArray(message?.content) ? message.content.map(part => part.text || '').join('') : message?.content;
const model = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, 'Bearer isolated-agent-key');
    const payload = Buffer.concat(await Array.fromAsync(req));
    const { messages } = JSON.parse(payload);
    const prompt = content(messages.findLast(message => message.role === 'user'));
    const stats = totals.get(prompt);
    stats.requests++;
    stats.bytes += payload.length;
    const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'test-' + stats.requests, object: 'chat.completion.chunk', created: 1, model: 'agent-runtime',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (prompt === stream) {
      emit({ role: 'assistant' });
      for (const text of chunks) { emit({ content: text }); await delay(5); }
      emit({}, 'stop');
    } else if (stats.requests <= (prompt === limit ? 12 : prompt === loop ? 6 : prompt === recover ? 3 : 1)) {
      const change = prompt === recover && stats.requests === 3;
      const name = prompt === cancel ? 'save_workflow' : prompt === question ? 'ask_user' :
        change ? 'find_workflow_target' : 'inspect_workflow';
      const args = prompt === cancel ? {} : prompt === question ? { question: '应保留哪一列？' } :
        change ? { connection: '示例数据库', table: 'sales_orders' }
          : { flowName: '不存在的测试流程' + (prompt === limit ? stats.requests : ''), scope: 'local' };
      emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + stats.requests, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] });
      emit({}, 'tool_calls');
    } else {
      if (prompt === recover) {
        const result = JSON.parse(content(messages.findLast(message => message.role === 'tool')));
        assert.equal(result.matches[0].table, 'sales_orders');
      }
      if (prompt === oversize) {
        const failure = JSON.parse(content(messages.findLast(message => message.role === 'tool')));
        assert.equal(failure.code, 'result_too_large');
        assert.equal(failure.ok, false);
      }
      emit({ role: 'assistant', content: prompt === recover ? '已找到订单表。' : '重复查找结束。' });
      emit({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  } catch (error) {
    console.error(error.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + desktop.port);
try {
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const appPage = () => browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes(':1420'));
  await expect.poll(() => Boolean(appPage()), { timeout: 45_000 }).toBe(true);
  const page = appPage();
  const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  await verifyBackend(invoke);
  await page.goto('http://localhost:1420/#collector');
  await page.reload();
  const launch = page.getByRole('button', { name: '打开 AI 助手' });
  const password = page.getByLabel('密码', { exact: true });
  await expect(launch.or(password)).toBeVisible({ timeout: 45_000 });
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(backend.username);
    await password.fill(backend.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(launch).toBeVisible({ timeout: 45_000 });
  await page.evaluate(() => { location.hash = '#collector'; });
  await invoke('ai_settings_save', { input: { provider: 'openai-compatible', protocol: 'chat-completions', model: 'agent-runtime',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'isolated-agent-key' } });
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible({ timeout: 30_000 });
  // Count Tauri channel events, independently of WebView visibility and paint throttling.
  const transportPrompts = baseline ? [stream] : [stream, oversize, question, ...Array(5).fill(cancel)];
  for (const prompt of process.argv.includes('--ui-only') ? [] : transportPrompts) {
    const stats = { requests: 0, bytes: 0 };
    totals.set(prompt, stats);
    const transport = await page.evaluate(async ({ prompt, cancel, oversize, stream, expected }) => {
      const { Channel, invoke } = await import('/node_modules/@tauri-apps/api/core.js');
      const runId = crypto.randomUUID(), threadId = crypto.randomUUID();
      const progress = new Channel();
      let text = '', deltas = 0, pending, lateApprovalRejected = false;
      progress.onmessage = event => {
        if (event.type === 'delta') { text += event.text; deltas++; }
        if (event.type !== 'tool') return;
        if (prompt === cancel && event.approve) {
          pending = invoke('agent_cancel', { runId }).then(async () => {
            try { await invoke('agent_tool_result', { runId, toolId: event.id, result: { ok: true } }); }
            catch (error) { lateApprovalRejected = (error?.message ?? String(error)).includes('工具请求已结束'); }
          });
        }
        else if (prompt === oversize && !event.approve) pending = invoke('agent_tool_result', {
          runId, toolId: event.id, result: { ok: true, data: '超'.repeat(12000) },
        });
        else throw new Error('非预期页面请求');
      };
      const request = { runId, threadId, text: prompt, page: { route: 'collector', title: '流程开发', details: { actionsAvailable: true } } };
      const turn = await invoke('agent_send', { request, progress });
      await pending;
      if (prompt === stream) {
        for (let n = 0; text !== expected && n < 50; n++) await new Promise(resolve => setTimeout(resolve, 20));
      }
      return { turn, text, deltas, lateApprovalRejected };
    }, { prompt, cancel, oversize, stream, expected: chunks.join('') });
    if (prompt === stream) {
      assert.equal(transport.text, chunks.join(''));
      if (!baseline) {
        assert.equal(transport.turn.reply.text, transport.text);
        assert.ok(transport.deltas > 0 && transport.deltas < chunks.length);
      }
      console.log('Tauri 流式消息', JSON.stringify({ fragments: chunks.length, deltas: transport.deltas }));
    }
    if (prompt === cancel) {
      assert.equal(stats.requests, 1);
      assert.equal(transport.turn.reply.activities[0].status, 'cancelled');
      assert.equal(transport.turn.reply.activities[0].detail, undefined);
      assert.equal(transport.lateApprovalRejected, true);
    }
    if (prompt === oversize) {
      assert.equal(stats.requests, 2);
      assert.match(transport.turn.reply.activities[0].detail, /内容过长/);
    }
    if (prompt === question) {
      assert.equal(stats.requests, 1);
      assert.equal(transport.turn.reply.text, '应保留哪一列？');
    }
  }
  await launch.click();
  const panel = page.getByRole('complementary', { name: 'AI 助手' });
  const transcript = panel.locator('.rd-agent-transcript');
  const input = panel.getByPlaceholder('给 AI 助手发消息');
  const uiPrompts = baseline ? [loop, recover, stream] : [loop, recover, stream, limit];
  for (const prompt of process.argv.includes('--transport-only') ? [] : uiPrompts) {
    await panel.getByRole('button', { name: '新建聊天' }).click();
    const stats = { requests: 0, bytes: 0 };
    totals.set(prompt, stats);
    await input.fill(prompt);
    const start = performance.now();
    await input.press('Enter');
    await expect.poll(() => stats.requests, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(transcript).toHaveAttribute('aria-busy', 'false', { timeout: 60_000 });
    stats.elapsedMs = Math.round(performance.now() - start);
    const thread = (await invoke('agent_threads')).find(item => item.title === prompt);
    const messages = await invoke('agent_messages', { threadId: thread.id });
    assert.equal(messages.length, 2);
    const reply = messages[1];
    stats.activities = reply.activities?.length ?? 0;
    console.log(prompt, JSON.stringify(stats));
    if (prompt === loop && !baseline) {
      assert.ok(stats.requests <= 3 && stats.activities <= 2);
      assert.match(reply.text, /未找到流程/);
    }
    if (prompt === limit) {
      assert.ok(stats.requests > 3 && stats.requests < 12);
      assert.equal(stats.activities, stats.requests);
      assert.match(reply.text, /已达到本轮工具调用上限/);
    }
    if (prompt === recover) {
      assert.equal(reply.text, '已找到订单表。');
      assert.equal(reply.activities.at(-1).status, 'succeeded');
    }
    if (prompt === stream) assert.equal(reply.text, chunks.join(''));
    await expect(transcript).toContainText(reply.text);
  }
} finally {
  await browser.close();
  model.closeAllConnections();
  model.close();
}
