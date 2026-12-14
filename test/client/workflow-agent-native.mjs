// Exercise the actual Tauri agent, WebView and data API. Use a local model
// transport with fixed tool calls so no application data leaves this test.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { desktop, backend, verifyBackend } from './agent-session.mjs';

assert.ok(process.argv.includes('--sync'));
const name = '订单核对导出';
const outputPath = join(desktop.runtime, 'orders-${taskid}.xlsx');
const prompt = '把示例数据库的 sales_orders 经过 Python 原样导出到 ' + outputPath + '，帮我核对输入，先不保存';
const actions = [
  ['find_workflow_target', {connection:'示例数据库',table:'sales_orders'}],
  ['draft_workflow', {name,nodes:[
    {id:'source_db',kind:'system-source',label:'查询订单',config:{connection:'示例数据库',table:'sales_orders'}},
    {id:'py',kind:'python',label:'逐行传递',config:{script:'def main(rows):\n    return {"rows": rows}'}},
    {id:'file',kind:'excel-write',label:'导出订单',config:{outputPath}}
  ]}],
  ['test_workflow',{date:'2026-12-08',nodeIds:['source_db']}],
];
const replies = [];
const content = message => Array.isArray(message?.content) ? message.content.map(part => part.text || '').join('') : message?.content;
let requests = 0;
let modelError;
const model = createServer(async (req,res) => {
  try {
    assert.equal(req.headers.authorization,'Bearer isolated-agent-key');
    const {messages} = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const index = requests++;
    assert.ok(index <= actions.length);
    if (index) {
      const tool = messages.findLast(message=>message.role==='tool');
      const response = JSON.parse(content(tool));
      replies.push(response);
      if (!response.ok) throw Error('工具未成功 ' + actions[index-1][0] + ' ' + String(response.message || response.code).slice(0,160));
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit = (delta,finish_reason=null) => res.write('data: '+JSON.stringify({
      id:'workflow-'+index,object:'chat.completion.chunk',created:1,model:'agent-runtime',
      choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    if (index < actions.length) {
      const [name,args] = actions[index];
      emit({role:'assistant',tool_calls:[{index:0,id:'step_'+index,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
      emit({},'tool_calls');
    } else {
      emit({role:'assistant',content:'已核对订单输入，草稿已生成。'});
      emit({},'stop');
    }
    res.end('data: [DONE]\n\n');
  } catch(error) {
    modelError ??= error;
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + desktop.port);
try {
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const appPage = () => browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes(':1420'));
  await expect.poll(() => Boolean(appPage()), { timeout: 100_000 }).toBe(true);
  const page = appPage();
  const invoke = (command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/, () => {});
  await verifyBackend(invoke);
  await page.goto('http://localhost:1420/#collector');
  await page.reload();
  const launch = page.getByRole('button', { name: '打开 AI 助手' });
  const password = page.getByLabel('密码', { exact: true });
  await expect(launch.or(password)).toBeVisible({ timeout: 100_000 });
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(backend.username);
    await password.fill(backend.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(launch).toBeVisible({ timeout: 100_000 });
  await page.evaluate(() => { location.hash = '#collector'; });
  await invoke('ai_settings_save', { input: { provider: 'openai-compatible', protocol: 'chat-completions', model: 'agent-runtime',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'isolated-agent-key' } });
  await expect(page.getByRole('button', { name: '新建流程' })).toBeVisible({ timeout: 30_000 });
  const jobs = async () => (await invoke('collector_job_list',{request:{scope:'local'}})).items.map(i=>i.id).sort();
  const before = await jobs();
  await page.getByRole('button',{name:'新建流程'}).click();
  await expect(page.locator('.workflow-node-card')).toHaveCount(4);
  await launch.click();
  const panel = page.getByRole('complementary',{name:'AI 助手'});
  const transcript = panel.locator('.rd-agent-transcript');
  const input = panel.getByPlaceholder('给 AI 助手发消息');
  await panel.getByRole('button',{name:'新建聊天'}).click();
  await input.fill(prompt);
  await input.press('Enter');
  await expect.poll(()=>requests,{timeout:65000}).toBeGreaterThan(0);
  await expect(transcript).toHaveAttribute('aria-busy','false',{timeout:120000});
  if (modelError) throw modelError;
  assert.equal(requests,4);
  assert.equal(replies[0].complete,true);
  assert.equal(replies[0].matches.length,1);
  assert.deepEqual(replies[1].nodes.map(n=>n.kind),['start','system-source','python','excel-write','end']);
  assert.equal(replies[1].edges,4);
  const read = replies[2].steps.find(step=>step.nodeId==='source_db');
  assert.equal(read.state,'succeeded');
  assert.equal(read.rowCount,120);
  await expect(page.getByLabel('流程名称',{exact:true})).toHaveValue(name);
  await expect(page.locator('.workflow-node-card')).toHaveCount(5);
  await expect(transcript).toContainText('草稿已生成');
  await expect(panel.getByRole('button',{name:'确认保存'})).toHaveCount(0);
  await assert.rejects(access(outputPath.replace('${taskid}','20261208')));
  assert.deepEqual(await jobs(),before);
  console.log(JSON.stringify({tools:actions.map(a=>a[0]),nodes:5,rows:read.rowCount,confirmationPrompts:0,saved:false}));
} finally {
  await browser.close();
  model.closeAllConnections();
  model.close();
}
