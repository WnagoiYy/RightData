import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { readFile } from 'node:fs/promises';
import { installNativeMock } from './mock-native.mjs';

async function openImport(page, data, control) {
  control.development = q => {
    if (q.action === 'preview') return {
      columns:data.columns, cacheKey:'preview-key', rowCount:data.rowCount,
      rows:data.rows.slice(0,100).map(row=>Object.fromEntries(data.columns.map((name,i)=>[name,row[i]]))),
    };
    if (q.action === 'prepare_import') {
      expect(q.cacheKey).toBe('preview-key');
      return data;
    }
    return [];
  };
  await page.goto('/#development');
  await page.getByRole('button',{name:/新建任务/}).click();
  await page.getByRole('button',{name:'添加脚本'}).click();
  await page.getByRole('button',{name:'测试脚本'}).click();
  await page.getByRole('button',{name:'新建表导入'}).click();
}

test('采集全量导入保留映射，首次导入不保存或启动任务', async ({page})=>{
  const control=await installNativeMock(page);
  const rows=Array.from({length:305},(_,i)=>['20261201',String(i+1),'跳过']);
  control.jobs.set('import-test',{id:'import-test',kind:'import',datasetId:'rights-db',state:'succeeded',result:{insertedRows:305}});
  control.requestHandlers=new Map([
    ['/api/v1/datasets/rights-db/tables',()=>({tables:control.requests.some(r=>r.path?.endsWith('/schema:mutate')) ? ['new_data'] : []})],
    ['/api/v1/datasets/rights-db/tables/new_data/schema',()=>({fields:[{name:'stat_date',dataType:'DATE'},{name:'序号',dataType:'BIGINT'}]})],
  ]);
  await openImport(page,{columns:['stat_date','编号','备注'],rows,rowCount:rows.length},control);
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('共 305 行');
  await dialog.getByPlaceholder('例如 monthly_sales').fill('new_data');
  const fields=dialog.locator('.rd-mapping-table .ant-table-row');
  await fields.nth(1).locator('input.ant-input').fill('序号');
  await fields.nth(2).getByRole('switch').click();
  await dialog.getByRole('button',{name:'建表并导入'}).click();
  await expect(dialog).toHaveCount(0);
  const csv=Buffer.from(control.requests.find(r=>r.command==='api_upload').bytes).toString();
  expect(csv.trim().split('\n')).toHaveLength(306);
  expect(csv).toContain('2026-12-01,305');
  expect(csv).not.toContain('跳过');
  expect(control.requests.some(r=>['save','run'].includes(r.action))).toBeFalsy();
  await expect(page.getByLabel('任务名称',{exact:true})).toHaveValue('new_data');
  await expect(page.locator('.dev-rules')).toContainText('stat_date · DATE');
  await page.getByRole('button',{name:/保存/}).first().click();
  await expect.poll(()=>control.requests.find(r=>r.action==='save')?.initialImport?.rows).toBe(305);
  expect(control.requests.find(r=>r.action==='save').job.importMapping).toEqual([{source:'stat_date',target:'stat_date'},{source:'编号',target:'序号'}]);
});

test('拒绝只有预览行的导入结果',async ({page})=>{
  const control=await installNativeMock(page);
  await openImport(page,{columns:['id'],rows:[[1]],rowCount:12000},control);
  await expect(page.getByText('采集结果不完整，已停止导入')).toBeVisible();
  expect(control.requests.some(r=>r.command==='api_upload')).toBeFalsy();
});

test('真实采集结果通过导入界面写入隔离示例数据库',async ({page})=>{
  test.skip(process.env.RD_LIVE_IMPORT!=='1');
  const read=async name=>JSON.parse((await readFile(new URL('../runtime/'+name,import.meta.url),'utf8')).replace(/^\uFEFF/,''));
  const data=await read('dev-import-fixture.json');
  const {address,username,password}=await read('dev-import-live-session.json');
  expect(address).toBe('http://127.0.0.1:18361');
  const login=await fetch(address+'/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password,remember:false})});
  const token=(await login.json()).data.accessToken;
  const control=await installNativeMock(page);
  async function send(path,method='GET',body,key){
    const headers={Authorization:'Bearer '+token};
    if(key) headers['Idempotency-Key']=key;
    if(body && !(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body);}
    const res=await fetch(address+path,{method,headers,body});
    const json=await res.json();
    if(json.code!=='ok') console.log(path,res.status,json.message);
    return {data:json,status:res.status,headers:{}};
  }
  const dataset=(await send('/api/v1/datasets')).data.data.datasets.find(d=>d.name==='示例数据库');
  const table='import_verify_'+Date.now();
  control.dataTransport=async (command,input)=>{
    if(!/^\/api\/v1\/(datasets|jobs|import-jobs|uploads)(\/|$)/.test(input.path))return;
    if(command==='api_upload'){
      const form=new FormData();
      form.set('purpose','import');
      form.set('file',new Blob([Buffer.from(input.bytes)],{type:'application/vnd.rightdata.import+csv'}),'result.csv');
      return send(input.path,'POST',form);
    }
    const reply=await send(input.path,input.method,input.body,input.idempotencyKey);
    if(reply.data.data?.state==='failed') console.log('import failure',reply.data.data.error);
    return reply;
  };
  await openImport(page,data,control);
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('示例数据库');
  await dialog.getByPlaceholder('例如 monthly_sales').fill(table);
  await dialog.getByRole('button',{name:'建表并导入'}).click();
  await expect(dialog).toHaveCount(0,{timeout:60000});
  const query=(await send('/api/v1/datasets/'+dataset.id+'/tables/'+table+'/query','POST',{limit:1,offset:data.rowCount-1})).data.data;
  expect(query.total).toBe(data.rowCount);
  expect(query.rows).toHaveLength(1);
  expect(Object.keys(query.rows[0])).toHaveLength(data.columns.length);
  console.log('verified rows',query.total,'columns',data.columns.length);
});
