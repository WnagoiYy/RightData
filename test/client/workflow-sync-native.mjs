// Run against start-integration-server.ps1 -SessionName workflow-perf -Port 18679
// and a fresh start-native-client.ps1 -OutputSessionFile test/runtime/workflow-perf-{before,after}.json.
// Only this isolated WebView, its separate local files, and the integration server may be written.
import assert from 'node:assert/strict';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { readFile, writeFile, readdir, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
const stage = process.argv[2];
assert.ok(['before', 'after'].includes(stage));
const runtime = path.join(root, 'test/runtime');
const sessionFile = async name => JSON.parse((await readFile(path.join(runtime, 'workflow-perf-' + name + '.json'), 'utf8')).replace(/^\uFEFF/, ''));
const session = await sessionFile('session');
const projection = process.env.RIGHTDATA_TEST_PROJECTION === '1';
const desktop = await sessionFile(projection ? 'projection' : stage);
const dir = desktop.runtime;
assert.equal(path.dirname(dir), runtime);
assert.match(path.basename(dir), /^client-native-[\da-f]{32}$/);
assert.equal(session.address, 'http://127.0.0.1:18679');
assert.equal(session.username, 'client-test');
assert.equal(desktop.port, projection ? 9256 : stage === 'before' ? 9254 : 9255);
assert.ok(Number.isInteger(desktop.pid));
const python = process.env.RIGHTDATA_TEST_PYTHON;
assert.ok(python);
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + desktop.port);
const page = browser.contexts()[0].pages().find(p => p.url().includes('localhost:1420'));
assert.ok(page);
page.setDefaultTimeout(90000);
await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/, () => {});
const invoke = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args)
  .catch(e => { throw new Error([e.code, e.message || String(e)].filter(Boolean).join(' ')); }), { cmd, args });
const request = async (method, endpoint, body) => {
  const res = await invoke('api_request', { request: { method, path: endpoint, body, idempotencyKey: method === 'POST' ? randomUUID() : undefined } });
  assert.equal(res.data.code, 'ok', res.data.message);
  return res.data.data;
};
const mk = (id, kind, config = {}, label = id) => ({ id, type: 'workflow', position: { x: 0, y: 140 }, data: { kind, config, label } });
const chain = (...items) => {
  const nodes = [mk('start', 'start'), ...items, mk('end', 'end')];
  nodes.forEach((n, i) => { n.position.x = 35 + i * 280; });
  return { flowVersion: 1, nodes, edges: nodes.slice(1).map((n, i) => ({ id: 'e' + i, source: nodes[i].id, target: n.id })) };
};
const day = '2026-12-08';
const save = (name, flow, extra) => invoke('collector_job_save', { input: { name, enabled: false, flow, ...extra } });
const run = (job, date = day, summaryOnly = false) => invoke('collector_run_start', { request: { jobId: job.id, date, summaryOnly } });
const jobs = () => invoke('collector_job_list', { request: { scope: 'local' } });
const logs = job => invoke('collector_run_list', { request: { jobId: job.id } });
const preview = flow => page.evaluate(async ({ flow, day }) => {
  const { collector } = await import('/src/lib/collector.ts');
  const steps = [];
  await collector.preview(flow, day, step => steps.push(step));
  return steps;
}, { flow, day });
const result = {};
const report = async (name, value) => {
  console.log(name, JSON.stringify(value));
  result[name] = value;
  await writeFile(path.join(dir, 'verification-' + suffix + '.json'), JSON.stringify(result, null, 2));
};
const measure = async (name, count, op) => {
  const times = [];
  for (let i = -1; i < count; i++) {
    const start = performance.now();
    await op(i);
    if (i >= 0) times.push(+(performance.now() - start).toFixed(1));
  }
  const medianMs = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
  await report(name, { medianMs, times });
};
const sample = (steps, id) => JSON.parse(steps.find(s => s.nodeId === id && s.state === 'succeeded').detail.sample);
const suffix = randomUUID().slice(0, 8);
const input = [{ code: '0001', city: '贵阳', note: '甲,乙' }, { code: '0002', city: '遵义', note: '=1+2' }];
let downloads = 0;
const server = createServer((req, res) => {
  if (req.url !== '/data/20261208.json') return res.writeHead(404).end();
  downloads++;
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ data: input }));
});
try {
  await verifyWorkflow();
} finally {
  server.close();
  await browser.close();
}

async function verifyWorkflow() {
  await invoke('transport_configure', { request: { serverUrl: session.address, allowPublicRelay: false, rebindInstance: true } });
  await page.goto('http://localhost:1420/#overview');
  await page.reload();
  const home = page.getByText('最近七天访问用户数', { exact: true });
  const password = page.getByLabel('密码', { exact: true });
  await home.or(password).first().waitFor();
  if (await password.isVisible()) {
    await page.getByLabel('账号或手机号', { exact: true }).fill(session.username);
    await password.fill(session.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(home).toBeVisible({ timeout: 45000 });
  await invoke('python_settings_save', { input: { defaultPath: python } });
  const connection = (await request('GET', '/api/v1/data-connections')).items.find(c => c.name === '示例数据库');
  assert.ok(connection);
  console.log('Connected to isolated test database');
  const query = async table => (await request('POST', '/api/v1/datasets/' + connection.datasetId + '/tables/' + table + '/query', { limit: 0 })).rows;
  const createTable = (table, columns) => request('POST', '/api/v1/datasets/' + connection.datasetId + '/schema:mutate', {
    action: 'create_table', table, fields: columns.map(name => ({ name, dataType: 'VARCHAR', nullable: true })),
  });
  const csvPath = path.join(dir, 'input-20261208.csv');
  if (stage === 'after' && projection) {
    assert.ok(process.env.DACP_JSESSIONID, '请提供有效集市登录');
    await invoke('dacp_credential_save',{request:{credential:process.env.DACP_JSESSIONID}});
    const {dacp}=JSON.parse(await readFile(path.join(root,'deploy/examples/dacp-daily/channel-daily.flow.json'),'utf8')).job.flow;
    const columns=['z_code','period_id','city','qty','amount','active','memo'];
    const types=['VARCHAR','VARCHAR','VARCHAR','INTEGER','DOUBLE','BOOLEAN','VARCHAR'];
    const values=[
      ['0001','20261208',' 贵阳 ',0,12.25,true,'=1+2'],
      ['0002','20261208','遵义',42,-0.5,false,''],
      ['0003','20261208','安顺',null,null,null,null],
    ];
    const expected=values.map(row=>Object.fromEntries(columns.map((c,i)=>[c,row[i]])));
    const sql=`SELECT '0001' AS z_code, '\${taskid}' AS period_id, ' 贵阳 ' AS city, 0 AS qty,
      CAST(12.25 AS FLOAT) AS amount, TRUE AS active, '=1+2' AS memo
      UNION ALL SELECT '0002','20261208','遵义',42,-0.5,FALSE,''
      UNION ALL SELECT '0003','20261208','安顺',NULL,NULL,NULL,NULL
      ORDER BY z_code`;
    const table='projection_'+suffix;
    const base='/api/v1/datasets/'+connection.datasetId;
    const outputPath=path.join(dir, table+'-${taskid}.xlsx');
    const file=outputPath.replace('${taskid}','20261208');
    const source=mk('market','source',{sql},'集市取数');
    const transform=mk('py','python',{
      inputs:[{name:'rows',source:'{{market.rows}}',type:'Array'}],
      outputs:[{name:'rows',type:'Array'}],
      script:`def main(rows):
    assert len(rows)==3
    assert all(list(row)==${JSON.stringify(columns)} for row in rows)
    assert [type(v).__name__ for v in rows[0].values()]==['str','str','str','int','float','bool','str']
    assert rows[1]['memo']=='' and rows[1]['active'] is False
    assert all(v is None for v in list(rows[2].values())[3:])
    return {'rows':rows}`
    },'Python 透传');
    const database=mk('db','write',{datasetId:connection.datasetId,table,mode:'append'},'写入系统库');
    const excel=mk('sheet','excel-write',{outputPath,sheet:'明细'},'写入 Excel');
    const flow={...chain(source,transform,database),dacp};
    excel.position={x:875,y:285};
    database.position.y=20;
    flow.nodes.splice(4,0,excel);
    flow.edges.push({id:'toSheet',source:'py',target:'sheet'},{id:'fromSheet',source:'sheet',target:'end'});
    await request('POST',base+'/schema:mutate',{action:'create_table',table,
      fields:columns.map((name,i)=>({name,dataType:types[i],nullable:true}))});
    const job=await save('双写核对 '+suffix,flow);
    await page.goto('http://localhost:1420/#collector');
    await page.reload();
    const row=page.locator('.collector-list-workspace tr[data-row-key="'+job.id+'"]');
    const locate=async()=>{
      await page.locator('.collector-list-workspace tr[data-row-key]').first().waitFor();
      for(let i=0;i<100&&!await row.count();i++){
        const next=page.locator('.collector-list-workspace .ant-pagination-next:not(.ant-pagination-disabled)');
        if(!await next.count())break;
        const active=page.locator('.collector-list-workspace .ant-pagination-item-active');
        const current=await active.textContent();
        await next.click();
        await expect(active).not.toHaveText(current);
      }
      await expect(row).toBeVisible();
    };
    const click=(scope,name)=>scope.getByRole('button',{name,exact:true}).click();
    await locate();
    await click(row,'编辑');
    await page.getByLabel('测试账期',{exact:true}).fill(day);
    await click(page,'测试');
    const panel=page.locator('.workflow-step-output');
    for(const name of ['集市取数','Python 透传']){
      await page.locator('.workflow-node-label').filter({hasText:name}).click();
      await expect(panel).toContainText(/成功|失败/,{timeout:120000});
      if((await panel.innerText()).includes('失败'))throw Error((await panel.innerText()).slice(0,180));
      await expect(panel.locator('thead th')).toHaveText(columns);
      await click(panel,'查看 JSON');
      const data=JSON.parse(await panel.locator('pre').innerText());
      assert.deepEqual(data.columns,columns);
      assert.deepEqual(data.rows,expected);
      await click(panel,'查看表格');
      console.log(name,'3 rows matched');
    }
    await expect(page.locator('.workflow-test-skipped').filter({hasText:/写入系统库|写入 Excel/})).toHaveCount(2,{timeout:60000});
    await click(panel,'放大节点输出');
    const dialog=page.getByRole('dialog');
    await expect(dialog.locator('thead th')).toHaveText(columns);
    await expect(page.getByText('流程测试完成',{exact:true})).toBeHidden({timeout:15000});
    await dialog.screenshot({path:path.join(dir,table+'.png')});
    await dialog.locator('.ant-modal-close').click();
    await assert.rejects(access(file),{code:'ENOENT'});
    assert.deepEqual(await query(table),[]);
    await page.getByRole('button',{name:/返回流程列表/}).click();
    await locate();
    await page.getByLabel('运行账期',{exact:true}).fill(day);
    await click(row,'运行');
    await expect(row).toContainText(/成功|失败/,{timeout:180000});
    const history=(await logs(job)).items[0];
    assert.equal(history.state,'succeeded',history.error);
    for(const id of ['market','py','db','sheet'])assert.equal(history.nodes.find(n=>n.nodeId===id).rowCount,3);
    const db=await request('POST',base+'/tables/'+table+'/query',{orderBy:[{field:'z_code',direction:'asc'}],limit:0});
    assert.deepEqual(db.fields.map(f=>f.name),columns);
    assert.deepEqual(db.fields.map(f=>f.dataType),types);
    assert.deepEqual(db.rows,expected);
    const back=sample(await preview(chain(mk('input','spreadsheet-source',{path:outputPath,sheet:'明细'}))),'input');
    assert.deepEqual(back.columns,columns);
    assert.deepEqual(back.rows,expected);
    const cells=JSON.parse(execFileSync(python,['-c',`import sys,json,zipfile,xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    sheet=ET.fromstring(z.read('xl/worksheets/sheet1.xml'))
    assert not sheet.findall('.//{*}f')
    print(json.dumps([[c.get('t','n') if len(c) else 'blank' for c in r] for r in sheet.findall('.//{*}row')]))`,file],{encoding:'utf8'}));
    const text='inlineStr', data=[text,text,text,'n','n','b',text];
    assert.deepEqual(cells,[columns.map(()=>text),data,data,[text,text,text,'blank','blank','blank','blank']]);
    await report('projection',{columns,types,table,workbook:path.basename(file),rows:3,matched:true,previewWrites:0});
    return;
  }
  const csv = () => mk('csv', 'text-source', { path: path.join(dir, 'input-$' + '{taskid}.csv'), delimiter: ',', quoted: true });
  const csvData = 'code,city,note\r\n0001,贵阳,"甲,乙"\r\n0002,遵义,=1+2\r\n';
  await writeFile(csvPath, csvData);
  if (stage === 'after' && process.env.RIGHTDATA_ALL_DATES === '1') {
    const {dateValues}=await import('../../client/extensions/dacp-workbench/src/dates.ts');
    const {dateVariableDescriptions}=await import('../../client/extensions/dacp-workbench/src/date-labels.ts');
    const bases=['2024-02-29','2024-03-31','2024-12-30','2025-01-01','2026-12-08','2026-12-31'];
    for (const date of bases) {
      const expected=dateValues(date);
      const keys=Object.keys(expected);
      assert.deepEqual(keys.sort(),Object.keys(dateVariableDescriptions()).sort());
      const flow=chain(mk('check','python',{script:'def main():\n    return '+JSON.stringify(Object.fromEntries(keys.map(k=>[k,'$'+'{'+k+'}']))) }));
      const steps=await page.evaluate(async ({flow,date})=>{
        const {collector}=await import('/src/lib/collector.ts');
        const steps=[];
        await collector.preview(flow,date,step=>steps.push(step));
        return steps;
      },{flow,date});
      assert.deepEqual(sample(steps,'check'),expected);
    }
    await report('dateMatrix',{dates:bases.length,variables:Object.keys(dateValues(day)).length,allMatched:true});
  }
  if (stage === 'after' && process.env.RIGHTDATA_TEST_BULK === '1') {
    const testBulk = async (count, width) => {
      const table = 'bulk_' + count + '_' + suffix;
      await createTable(table, Object.keys(input[0]));
      const note = '甲\\"'.repeat(width);
      const values = Array.from({ length: count }, (_, i) => [String(i).padStart(6, '0'), '贵阳', '"' + note.replaceAll('"', '""') + i + '"'].join(','));
      await writeFile(csvPath, 'code,city,note\n' + values.join('\n'));
      const job = await save('跨页读写核对 ' + count, chain(csv(), mk('out', 'write', {datasetId:connection.datasetId, table, mode:'append'})));
      const start = performance.now();
      const done = await run(job, day, true);
      const ms = Math.round(performance.now()-start);
      assert.equal(done.rowCount, count);
      const back = async (sql, first, n) => {
        const read = mk('system', 'system-source', {connectionId:connection.id, ...(sql?{mode:'sql',sql}:{mode:'table',table})});
        const verify = mk('verify', 'python', {
          inputs:[{name:'rows',source:'{{system.rows}}'}],
          outputs:[{name:'checked',type:'Number'}],
          script:"def main(rows):\n    assert len(rows)=="+n+", len(rows)\n    for i, row in enumerate(rows,"+first+"):\n        assert row == {'code':str(i).zfill(6),'city':'贵阳','note':"+JSON.stringify('甲\\"')+"*"+width+"+str(i)}, i\n    return {'checked':len(rows)}"
        });
        const steps = await preview(chain(read,verify));
        const detail=steps.find(s=>s.nodeId==='system' && s.state==='succeeded').detail;
        assert.equal(detail.rowCount, n);
        if (width) assert.ok(JSON.parse(detail.sample));
        assert.equal(sample(steps,'verify').checked, n);
      };
      await back('',0,count);
      if (count>2509) {
        const sql = 'SELECT code,city,note FROM ' + table + " WHERE city='贵阳' ORDER BY code";
        const one = await request('POST','/api/v1/datasets/'+connection.datasetId+'/sql:query',{sql});
        assert.ok(one.rows.length < 1507, '请以 RIGHTDATA_MAX_RESULT_ROWS=1000 启动测试服务');
        await back(sql,0,count);
        await back(sql+' LIMIT 1507 OFFSET 1002',1002,1507);
      }
      await report('bulk'+count, {rows:count, ms, matched:true, window:count>2509?1507:undefined});
    };
    try {
      await testBulk(3500,0);
      await testBulk(350,1500);
    } finally {
      await writeFile(csvPath,csvData);
    }
  }
  if (process.env.RIGHTDATA_BENCH_SERVER) {
    const table = 'batch_' + suffix;
    await createTable(table, Object.keys(input[0]));
    const batchSize = 1500;
    const flow = chain(csv(), mk('out', 'write', { datasetId: connection.datasetId, table, mode: 'append' }));
    await writeFile(csvPath, 'code,city,note\n' + Array.from({length: batchSize}, (_, i) => [String(i).padStart(5,'0'), '贵阳', '行' + i].join(',')).join('\n'));
    await measure('commit1500', 3, async () => {
      const job = await save('批量数据库写入', flow);
      const response = await run(job, day, true);
      assert.equal(response.rowCount, batchSize);
    });
    const totals = await request('POST', '/api/v1/datasets/' + connection.datasetId + '/tables/' + table + '/query', { limit: 100 });
    assert.equal(totals.total, batchSize * 4);
    await report('databaseRows', totals.total);
    await writeFile(csvPath, csvData);
  }
  const runBench = !process.env.RIGHTDATA_SKIP_BENCH;
  if (runBench) {
    const long = chain(...Array.from({ length: 78 }, (_, i) => mk('gate' + i, 'condition', { field: 'taskid', op: 'exists' })));
    long.nodes.reverse();
    const draft = await save('逆序画布', long);
    await measure('plan80Save', 5, () => save(draft.name, long, { id: draft.id }));
    const count = 10000;
    const lines = Array.from({ length: count }, (_, i) => [String(i).padStart(6, '0'), '贵阳', '明细' + i].join(','));
    await writeFile(csvPath, 'code,city,note\n' + lines.join('\n'));
    const dbPath = path.join(dir, 'sync-' + suffix + '.sqlite');
    const batch = chain(csv(), mk('filter', 'condition', { field: 'code', op: 'exists', mode: 'filter' }),
      mk('verify', 'python', { inputs: [{ name: 'rows', source: '{{filter.rows}}' }], outputs: [{ name: 'rows', type: 'Array' }],
        script: "def main(rows):\n    assert len(rows)==10000\n    assert all(r=={'code':str(i).zfill(6),'city':'贵阳','note':'明细'+str(i)} for i,r in enumerate(rows))\n    return {'rows':rows}" }),
      mk('out', 'write', { databasePath: dbPath, table: 'synced' }));
    const batchJob = await save('本机批量同步', batch);
    await measure('preview10000', 5, async () => {
      const steps = await preview(batch);
      assert.equal(steps.find(s => s.nodeId === 'verify' && s.state === 'succeeded').detail.rowCount, count);
      assert.equal(steps.find(s => s.nodeId === 'out' && s.state === 'skipped').detail.rowCount, count);
    });
    await assert.rejects(access(dbPath));
    const done = await run(batchJob, day, true);
    assert.equal(done.rowCount, count);
    assert.equal((await run(batchJob)).state, 'already_succeeded');
    const verified = JSON.parse(execFileSync(python, ['-c', 'import sqlite3,sys,json\nwith sqlite3.connect(sys.argv[1]) as db:print(json.dumps(list(db.execute("select code,city,note from synced order by code"))))', dbPath], { encoding: 'utf8' }));
    assert.deepEqual(verified.map(r => r.join(',')), lines);
    await report('sqliteCount', verified.length);
    const historyDir = path.join(dir, 'state');
    const journal = (await readdir(historyDir, { recursive: true })).filter(f => path.basename(f) === 'workflows.journal');
    assert.equal(journal.length, 1);
    const old = (await logs(batchJob)).items[0];
    const history = Array.from({ length: 1000 }, (_, i) => ({ ...old, id: 'historic-' + i, jobId: 'historic' }));
    // Append only to the isolated test journal, after a fully committed run, with all jobs disabled.
    const { appendFile } = await import('node:fs/promises');
    await appendFile(path.join(historyDir, journal[0]), JSON.stringify({ journal_version: 2, jobs: { upsert: [], remove: [] }, runs: { upsert: history, remove: [] } }) + '\n');
    assert.equal((await logs({ id: 'historic' })).items.length, 1000);
    await measure('list1000', 9, async () => assert.ok((await jobs()).items.length >= 2));
    await measure('logs1000', 9, async () => assert.equal((await logs(batchJob)).items.length, 1));
    await measure('save1000', 5, () => save(draft.name, chain(), { id: draft.id }));
    await writeFile(csvPath, csvData);
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const net = () => mk('download', 'python', { inputs: [{ name: 'day', source: '{{start.taskid}}' }], outputs: [{ name: 'rows', type: 'Array' }],
    script: "import json,urllib.request\ndef main(day):\n    http=urllib.request.build_opener(urllib.request.ProxyHandler({}))\n    with http.open('http://127.0.0.1:" + server.address().port + "/data/'+day+'.json',timeout=10) as r:\n        return {'rows':json.load(r)['data']}" });
  const write = table => mk('out', 'write', { datasetId: connection.datasetId, table, mode: 'append' });
  if (stage === 'after' && process.env.RIGHTDATA_TEST_CHANNEL_DAILY === '1') {
    assert.ok(process.env.DACP_JSESSIONID,'需要有效的 DACP 登录');
    await invoke('dacp_credential_save',{request:{credential:process.env.DACP_JSESSIONID}});
    const template = JSON.parse(await readFile(path.join(root,'deploy/examples/dacp-daily/channel-daily.flow.json'),'utf8'));
    const {dacp,nodes} = template.job.flow;
    const sql = (await readFile(path.join(root,'deploy/examples/dacp-daily/channel-metrics.sql'),'utf8')).trim()
      .split(/\r?\nUNION ALL\r?\n(?=SELECT '\$\{taskid\}' AS 账期)/);
    assert.equal(sql.length,3);
    const labels=['全渠道','泛渠道','指定工号'];
    const ids=labels.map((_,i)=>'channel'+i);
    const flow = {flowVersion:1,dacp,nodes:[mk('start','start'),...ids.map((id,i)=>mk(id,'source',{sql:sql[i]},labels[i])),mk('end','end')],
      edges:ids.flatMap(id=>[{id:'a'+id,source:'start',target:id},{id:'b'+id,source:id,target:'end'}])};
    const check=nodes.find(n=>n.id==='write').data.config.rollupCheck;
    const t=performance.now();
    // Never return raw results or SQL across CDP; assert on counts only.
    const summary=await page.evaluate(async ({flow,day,ids,check})=>{
      const {collector}=await import('/src/lib/collector.ts');
      const result=await collector.preview(flow,day,()=>{},{date:day,nodeIds:ids,check});
      return result.steps.filter(s=>ids.includes(s.nodeId)).map(({nodeId,state,detail})=>({
        nodeId,state,rows:detail.rowCount,totals:detail.check?.matchedRows,passed:detail.check?.passed,
        error:detail.error?.split('\n')[0].slice(0,110)
      }));
    },{flow,day,ids,check:{field:check.field,value:check.value}});
    await report('channelDaily',{day,summary,ms:Math.round(performance.now()-t)});
    assert.equal(summary.length,ids.length);
    assert.ok(summary.every(s=>s.state==='succeeded' && s.totals===1));
  }
  if (process.env.DACP_JSESSIONID && process.env.RIGHTDATA_TEST_DACP === '1') {
    try {
      await invoke('dacp_credential_save', { request: { credential: process.env.DACP_JSESSIONID } });
      const template = JSON.parse(await readFile(path.join(root, 'deploy/examples/dacp-daily/channel-daily.flow.json'), 'utf8'));
      const table = 'test_dacp_' + suffix;
      await createTable(table, ['period_id', 'source_id']);
      const flow = chain(mk('market', 'source', { sql: "SELECT '$" + "{taskid}' AS period_id, 'RD' AS source_id" }), write(table));
      flow.dacp = template.job.flow.dacp;
      const job = await save('集市同步', flow);
      const runResult = await run(job);
      assert.equal(runResult.rowCount, 1);
      const dbRows = await query(table);
      assert.equal(dbRows.length, 1);
      assert.deepEqual(Object.values(dbRows[0]).sort(), ['20261208', 'RD']);
      await report('dacp', { rows: dbRows.length, matched: true });
    } catch (error) {
      throw new Error('集市测试失败 ' + String(error.message || error).split('\n')[0].replaceAll(process.env.DACP_JSESSIONID, '[已隐藏]').slice(0, 180));
    }
    if (stage === 'after' && process.env.RIGHTDATA_TEST_DACP_FULL === '1') {
      const { dacp } = JSON.parse(await readFile(path.join(root, 'deploy/examples/dacp-daily/channel-daily.flow.json'), 'utf8')).job.flow;
      const source = sql => mk('market', 'source', { sql }, '集市核对');
      if (process.env.RIGHTDATA_TEST_MARKET) {
        const dsName = process.env.RIGHTDATA_TEST_MARKET;
        const route = chain(source("SELECT 'A' AS code, '${taskid}' AS period_id"),
          mk('next', 'source', {sql:"SELECT 'B' AS code, '${pdtaskid}' AS period_id"},'第二次取数'));
        route.dacp = {...dacp, dsName, env:'prod'};
        const steps = await preview(route);
        assert.deepEqual(sample(steps, 'market').rows, [{code:'A',period_id:'20261208'}]);
        assert.deepEqual(sample(steps, 'next').rows, [{code:'B',period_id:'20261207'}]);
        const current = id => steps.find(s => s.nodeId === id && s.state === 'succeeded').detail.route;
        const first = current('market');
        assert.equal(first, current('next'));
        const saved = await save('集市连接自动切换', route);
        const done = await run(saved, day, true);
        const events = (await logs(saved)).items[0].nodes;
        const entry = events.find(n => n.nodeId === 'market');
        const later = events.find(n => n.nodeId === 'next');
        assert.equal(entry.dsName, later.dsName);
        assert.equal(entry.env, later.env);
        assert.equal((await jobs()).items.find(j => j.id === saved.id).flow.dacp.dsName, dsName);
        if (process.env.RIGHTDATA_EXPECT_SWITCH) {
          assert.ok(first && first.includes('本次使用'));
          assert.ok(entry.messages?.[0].includes('连接已关闭'));
          assert.ok(entry.dsName !== dsName || entry.env !== 'prod');
          assert.equal(later.messages?.length ?? 0, 0);
        }
        await report('marketSwitch', { requested: dsName, preview:first, messages:entry.messages, reused:later.dsName, savedChoiceUnchanged:true, rowsWritten:done.rowCount });
      }
      const fromMarket = (sql, ...nodes) => ({ ...chain(source(sql), ...nodes), dacp });
      const typed = fromMarket("SELECT 1 AS seq, CAST(NULL AS INTEGER) AS amount, '0007' AS code, CAST(NULL AS BOOLEAN) AS flag, ' 贵阳 ' AS city UNION ALL SELECT 2, 42, '', FALSE, '遵义' UNION ALL SELECT 3, 0, '00', TRUE, NULL ORDER BY seq DESC;");
      const typedRows = [
        { seq: 3, amount: 0, code: '00', flag: true, city: null },
        { seq: 2, amount: 42, code: '', flag: false, city: '遵义' },
        { seq: 1, amount: null, code: '0007', flag: null, city: ' 贵阳 ' },
      ];
      const values = sample(await preview(typed), 'market');
      assert.deepEqual(values.rows, typedRows);
      assert.deepEqual(values.columns, ['seq', 'amount', 'code', 'flag', 'city']);
      const empty = sample(await preview(fromMarket("SELECT 1 AS a WHERE 1=0")), 'market');
      assert.deepEqual(empty.rows, []);
      assert.deepEqual(empty.columns, ['a']);
      const hidden = sample(await preview(fromMarket("WITH s AS (SELECT 1 AS sort_no, 'b' AS label UNION ALL SELECT 2, 'a') SELECT p.label, COUNT(*) AS n FROM s p GROUP BY p.sort_no,p.label ORDER BY p.sort_no")), 'market');
      assert.deepEqual(hidden.rows, [{ label: 'b', n: 1 }, { label: 'a', n: 1 }]);
      await report('typedDacp', { rows: 3, nulls: true, empty: true, whitespace: true, hiddenSort: true });
      const countTable = 'guard_' + suffix;
      await createTable(countTable, ['code']);
      const tooMany = fromMarket("SELECT 'x' AS code UNION ALL SELECT 'y' UNION ALL SELECT 'z'", write(countTable));
      tooMany.dacp = { ...dacp, limit: '2' };
      const blocked = await save('限制保护', tooMany);
      await assert.rejects(run(blocked), /超过 2 行/);
      const control = fromMarket("SELECT 'left' || CHR(31) || 'right' AS code", write(countTable));
      await assert.rejects(run(await save('分隔符保护', control)), /控制字符/);
      assert.deepEqual(await query(countTable), []);
      await report('dacpBeforeWrite', { overflowStopped: true, separatorStopped: true, written: 0 });
      const digits = Array.from({ length: 10 }, (_, i) => 'SELECT ' + i + ' AS d').join(' UNION ALL ');
      const sql = "WITH digits AS (" + digits + ") SELECT a.d * 10000 + b.d * 1000 + c.d * 100 + d.d * 10 + e.d AS seq, '${taskid}' AS period_id FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e ORDER BY seq DESC";
      const verify = mk('verify', 'python', { inputs: [{ name: 'rows', source: '{{market.rows}}' }], outputs: [{ name: 'checked', type: 'Number' }],
        script: "def main(rows):\n    assert len(rows) == 100000, len(rows)\n    for i, item in enumerate(rows):\n        assert item == {'seq': 99999-i, 'period_id': '${taskid}'}, (i, item)\n    return {'checked':len(rows), 'first':rows[0], 'last':rows[-1]}" }, 'Python 逐行核对');
      const started = performance.now();
      const steps = await preview(fromMarket(sql, verify));
      assert.equal(steps.find(s => s.nodeId === 'market' && s.state === 'succeeded').detail.rowCount, 100000);
      const proof = sample(steps, 'verify');
      assert.equal(proof.checked, 100000);
      await report('dacp100000', { ...proof, timeMs: Math.round(performance.now() - started) });
      if (process.env.RIGHTDATA_DACP_WRITE_FULL === '1') {
        const table = 'sync_all_' + suffix;
        await createTable(table, ['seq','period_id']);
        const job = await save('集市十万行写入核对', fromMarket(sql, write(table)));
        const t = performance.now();
        const done = await run(job, day, true);
        assert.equal(done.rowCount, 100000);
        const ms = Math.round(performance.now()-t);
        const rows = await request('POST','/api/v1/datasets/'+connection.datasetId+'/tables/'+table+'/query', {limit:1});
        assert.equal(rows.total,100000);
        const read = mk('system','system-source',{connectionId:connection.id,mode:'sql',sql:'SELECT seq,period_id FROM '+table+' ORDER BY seq LIMIT 1507 OFFSET 1002'});
        const check = mk('verify','python',{inputs:[{name:'rows',source:'{{system.rows}}'}],outputs:[{name:'checked',type:'Number'}],
          script:"def main(rows):\n    assert len(rows)==1507\n    expected=sorted(map(str,range(100000)))[1002:2509]\n    assert all(int(float(r['seq']))==int(x) and r['period_id']=='20261208' for r,x in zip(rows,expected))\n    return {'checked':len(rows)}"});
        const back = await preview(chain(read,check));
        assert.equal(sample(back,'verify').checked,1507);
        assert.equal((await run(job,day,true)).state,'already_succeeded');
        await report('dacpFullWrite',{rows:rows.total,ms,checked:1507,idempotent:true});
      }
    }
  }
  for (const source of [csv, net]) {
    const node = source();
    const table = 'test_' + node.id + '_' + suffix;
    await createTable(table, Object.keys(input[0]));
    const flow = chain(node, write(table));
    const steps = await preview(flow);
    assert.deepEqual(sample(steps, node.id).rows, input);
    const job = await save('同步 ' + node.id, flow);
    const output = await run(job);
    assert.equal(output.rowCount, input.length);
    assert.deepEqual(output.outputs[node.id].rows, input);
    assert.equal((await run(job)).state, 'already_succeeded');
    assert.deepEqual((await query(table)).sort((a,b) => a.code.localeCompare(b.code)), input);
    const record = (await logs(job)).items[0];
    if (stage === 'after') {
      assert.equal(record.nodes.find(n => n.nodeId === node.id).rowCount, input.length);
      assert.equal(record.nodes.find(n => n.nodeId === 'out').rowCount, input.length);
    }
    await report(node.id + 'ToDatabase', { rows: record.rows, matched: true });
  }
  assert.equal(downloads, 2);
  if (stage === 'after' && process.env.RIGHTDATA_TEST_DATES === '1') {
    const convert = id => mk('convert', 'python', {
      inputs: [{ name: 'rows', source: '{{' + id + '.rows}}' }, { name: 'pday', source: '${pdtaskid}' }],
      outputs: [{ name: 'rows', type: 'Array' }],
      script: "def main(rows,pday):\n    assert pday == '20261207'\n    assert '${taskdate}' == '2026-12-08'\n    assert '${taskid}' == '20261208' and '${d_taskid}' == '2026-12-01'\n    return {'rows':rows,'columns':['code','city','note']}"
    });
    const expected = (await request('POST', '/api/v1/datasets/' + connection.datasetId + '/sql:query',
      { sql: 'SELECT order_id, quantity FROM sales_orders WHERE quantity > 8 ORDER BY order_id LIMIT 7' })).rows;
    const system = mk('system', 'system-source', { connectionId: connection.id, mode: 'sql',
      sql: 'SELECT order_id, quantity FROM sales_orders WHERE quantity > ${dd} ORDER BY order_id LIMIT 7' });
    const tested = sample(await preview(chain(system)), 'system');
    assert.ok(expected.length > 0);
    assert.deepEqual(tested.rows, expected.slice(0, 5));
    const sqlLocal = mk('query', 'sql', { databaseType: 'sqlite', databasePath: path.join(dir, 'test-${taskid}.sqlite'),
      sql: "SELECT '${taskdate}' AS period, '${pdtaskid}' AS prev" });
    execFileSync(python, ['-c', 'import sqlite3,sys;sqlite3.connect(sys.argv[1]).close()', path.join(dir, 'test-20261208.sqlite')]);
    assert.deepEqual(sample(await preview(chain(sqlLocal)), 'query').rows, [{period: day, prev:'20261207'}]);
    const json = path.join(dir, 'input-20261208.json');
    await writeFile(json, JSON.stringify({ data: input }));
    const jsonSource = mk('json', 'json-source', { path: path.join(dir, 'input-${taskid}.json'), jsonPath: 'data' });
    const network = net();
    network.data.config.script = network.data.config.script.replace("'+day+'", "${taskid}");
    for (const node of [csv(), jsonSource, network]) {
      const outputPath = path.join(dir, 'out-' + node.id + '-' + suffix + '-${taskid}.xlsx');
      const file = outputPath.replace('${taskid}', '20261208');
      const flow = chain(node, convert(node.id), mk('sheet', 'excel-write', { outputPath, sheet: '日报${mm}${dd}' }));
      const steps = await preview(flow);
      assert.deepEqual(sample(steps, 'convert').rows, input);
      await assert.rejects(access(file));
      const job = await save('文件核对 ' + node.id, flow);
      const done = await run(job, day, true);
      assert.equal(done.rowCount, 2);
      await access(file);
      const read = chain(mk('input', 'spreadsheet-source', { path: outputPath, sheet: '日报1208' }), convert('input'));
      const back = await preview(read);
      assert.deepEqual(sample(back, 'input').columns, Object.keys(input[0]));
      assert.deepEqual(sample(back, 'convert').rows, input);
      assert.equal((await run(job)).state, 'already_succeeded');
      const history = await logs(job);
      assert.equal(history.items[0].nodes.find(n => n.nodeId === 'sheet').rowCount, 2);
      await report(node.id + 'ToExcel', { rows: 2, previewDidNotWrite: true, roundTrip: true });
    }
    await report('dateVariables', { systemSql: expected.length, localSql: true, pythonCode: true, parameter: true, filenames: true, sheet: true });
  }
}
