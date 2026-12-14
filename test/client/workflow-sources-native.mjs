import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const sync=process.argv.includes('--sync');
const readSession=async file=>JSON.parse((await readFile(path.join(root,'test/runtime',file),'utf8')).replace(/^\uFEFF/,''));
const session=await readSession(sync?'workflow-perf-session.json':'workflow-source-session.json');
assert.equal(session.address,sync?'http://127.0.0.1:18679':'http://127.0.0.1:18658');
const port=sync?9255:9238;
if(sync) assert.equal((await readSession('workflow-perf-after.json')).port,port);
const browser=await chromium.connectOverCDP('http://127.0.0.1:'+port);
const page=browser.contexts()[0].pages().find(p=>p.url().includes(':1420'));
assert.ok(page,'native WebView must load the development application');
page.setDefaultTimeout(60000);
const invoke=(cmd,args={})=>page.evaluate(({cmd,args})=>window.__TAURI_INTERNALS__.invoke(cmd,args),{cmd,args});
const request=async(method,endpoint,body)=>{
  const response=await invoke('api_request',{request:{method,path:endpoint,body}});
  assert.equal(response.data.code,'ok',response.data.message);
  return response.data.data;
};
const dir=path.join(root,sync?'test/runtime/workflow-sync-sources':'test/results/workflow-sources-native');
await mkdir(dir,{recursive:true});
const results=[];
try{
  if(sync){
    const state=await invoke('transport_get_state');
    assert.equal(state.settings.serverUrl.replace(/\/$/,''),session.address);
    assert.equal(state.settings.allowPublicRelay,false);
    await page.routeWebSocket(/^ws:\/\/localhost:1420\/\?token=/,()=>{});
  }
  await invoke('transport_configure',{request:{serverUrl:session.address,allowPublicRelay:false,rebindInstance:true}});
  await page.goto('http://localhost:1420/#overview');
  await page.reload();
  await page.getByText('最近七天访问用户数',{exact:true}).or(page.getByLabel('密码',{exact:true})).first().waitFor();
  if (await page.getByLabel('密码',{exact:true}).isVisible()) {
  await page.getByLabel('账号或手机号',{exact:true}).fill(session.username);
  await page.getByLabel('密码',{exact:true}).fill(session.password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  }
  await expect(page.getByText('最近七天访问用户数',{exact:true})).toBeVisible({timeout:45000});
  await invoke('python_settings_save',{input:{defaultPath:process.env.RIGHTDATA_TEST_PYTHON}});
  const connection=(await request('GET','/api/v1/data-connections')).items.find(c=>c.name==='示例数据库');
  assert.ok(connection);
  const base='/api/v1/datasets/'+encodeURIComponent(connection.datasetId);
  const table='sales_orders';
  const db=await request('POST',base+'/tables/'+table+'/query',{orderBy:[{field:'order_id',direction:'asc'}],limit:0});
  assert.ok(db.total && db.rows.length===db.total);
  const sql='SELECT order_id, region, quantity FROM sales_orders ORDER BY order_id LIMIT 7';
  const statement=await request('POST',base+'/sql:query',{sql});
  assert.equal(statement.rows.length,7);
  const rows=[{编号:'0001',地区:'贵阳',说明:'甲,乙丙'},{编号:'0002',地区:'遵义',说明:'空 格'}];
  const text=path.join(session.runtime,'文本验收.csv');
  await writeFile(text,'\uFEFF编号,地区,说明\r\n0001, 贵阳 ,"甲,乙\r\n丙"\r\n0002,遵义,空 格\r\n');
  const values=[{编号:'0002',数量:0,启用:false,备注:null,属性:{分类:['甲','乙']}},{编号:'0003',数量:2.5,启用:true,备注:'贵阳',属性:{分类:[]}}];
  const jf=path.join(session.runtime,'对象验收.json');await writeFile(jf,JSON.stringify({data:{items:values}}));
  const fixtures=path.join(root,'test/client/fixtures/workflow-sources');
  const cases=[
    ['读表','system-source',{},db.fields.map(f=>f.name),db.rows],
    ['受控SQL','system-source',{},statement.fields.map(f=>f.name),statement.rows],
    ...['xls','xlsx'].map(ext=>[ext,'spreadsheet-source',{path:path.join(fixtures,'sheet.'+ext),sheet:'明细',headerRow:2},['城市','数量','启用'],[{城市:'贵阳',数量:42,启用:true}]]),
    ['文本','text-source',{path:text,delimiter:',',quoted:true,trimWhitespace:true},Object.keys(rows[0]),rows],
    ['JSON数组','json-source',{path:jf,jsonPath:'data.items'},Object.keys(values[0]),values],
    ['JSON对象','json-source',{path:jf,jsonPath:'data'},['items'],[{items:values}]],
  ];
  const findRow=async row=>{
    await page.locator('.collector-list-workspace tr[data-row-key]').first().waitFor();
    for(let i=0;i<100 && !await row.count();i++){
      const next=page.locator('.collector-list-workspace .ant-pagination-next:not(.ant-pagination-disabled)');
      if(!await next.count()) break;
      const current=await page.locator('.collector-list-workspace .ant-pagination-item-active').textContent();
      await next.click();
      await expect(page.locator('.collector-list-workspace .ant-pagination-item-active')).not.toHaveText(current);
    }
  };
  if (sync && process.argv.includes('--editor')) {
    const name='账期明细导出 '+Date.now().toString().slice(-8);
    const day='2026-12-08', compact='20261208', token='${taskid}';
    const input=path.join(dir,'明细-');
    const target=path.join(dir,name+'-');
    const file=target+compact+'.xlsx';
    await writeFile(input+compact+'.csv','编号,城市,备注\r\n0001,贵阳,"甲,乙"\r\n0002,遵义,=1+2\r\n');
    const expected=[['0001','贵阳','甲,乙'],['0002','遵义','=1+2']];
    const button=(name,scope=page)=>scope.getByRole('button',{name,exact:true});
    const card=name=>page.locator('.workflow-node-label').filter({hasText:name});
    const panel=page.getByRole('complementary',{name:'节点配置'});
    const setPath=async (label,stem,suffix)=>{
      const field=panel.getByLabel(label,{exact:true});
      await field.fill(stem+suffix);
      await field.evaluate((el,index)=>el.setSelectionRange(index,index),stem.length);
      await button('插入'+label+'日期变量').click();
      const search=page.getByLabel('搜索日期变量',{exact:true});
      await search.fill('taskid');
      await search.press('Enter');
      await expect(field).toHaveValue(stem+token+suffix);
    };
    await page.evaluate(()=>{location.hash='collector';});
    await page.reload();
    await button('新建流程').click();
    await page.getByLabel('流程名称',{exact:true}).fill(name);
    await page.getByLabel('测试账期',{exact:true}).fill(day);
    await button('节点库').click();
    await button('文本数据源').click();
    if(await button('收起节点库').isVisible()) await button('收起节点库').click();
    await expect(page.locator('.workflow-node-card')).toHaveCount(4);
    await setPath('文件路径',input,'.csv');
    await button('插入节点').click();
    await page.getByRole('menuitem',{name:/Python 脚本/}).click();
    await expect(panel.getByLabel('输入变量 1 名称')).toHaveValue('rows');
    await expect(panel.getByLabel('输出变量 1 名称')).toHaveValue('rows');
    await card('写入数据库').click();
    await button('切换节点类型').click();
    await page.getByRole('menuitem',{name:/写入 Excel/}).click();
    await setPath('输出文件',target,'.xlsx');
    await button('测试').click();
    const detail=panel.locator('.workflow-step-output');
    await expect(detail).toContainText('已校验 2 行',{timeout:90000});
    await assert.rejects(access(file),{code:'ENOENT'});
    await card('Python 脚本').click();
    await expect(detail).toContainText('共 2 行');
    await button('放大节点输出').click();
    const dialog=page.getByRole('dialog');
    await expect(dialog.getByRole('table').locator('tbody tr')).toHaveCount(2);
    const matrix=await dialog.getByRole('table').locator('tbody tr').evaluateAll(list=>list.map(row=>Array.from(row.cells,c=>c.textContent)));
    const names=await dialog.getByRole('table').locator('thead th').allTextContents();
    assert.deepEqual(names,['编号','城市','备注']);
    assert.deepEqual(matrix,expected);
    await expect(page.getByText('流程测试完成',{exact:true})).toBeHidden({timeout:15000});
    await page.screenshot({path:path.join(dir,'excel-preview.png')});
    await dialog.locator('.ant-modal-close').click();
    await button('保存流程').click();
    await expect(page.getByLabel('运行账期',{exact:true})).toHaveValue(day);
    const job=(await invoke('collector_job_list',{request:{scope:'local'}})).items.find(job=>job.name===name);
    assert.ok(job);
    assert.equal(job.flow.nodes.length,5);
    const row=page.locator('.collector-list-workspace tr[data-row-key="'+job.id+'"]');
    await findRow(row);
    await button('运行',row).click();
    await expect(row).toContainText('成功',{timeout:90000});
    await access(file);
    await button('日志',row).click();
    await dialog.locator('.ant-table-row-expand-icon').first().click();
    await expect(dialog.getByRole('cell',{name:'写入 Excel',exact:true})).toBeVisible();
    await page.screenshot({path:path.join(dir,'excel-history.png')});
    await dialog.locator('.ant-modal-close').click();
    const history=(await invoke('collector_run_list',{request:{jobId:job.id}})).items[0];
    assert.equal(history.rows,2);
    assert.equal(history.taskdate,day);
    assert.equal(history.nodes.filter(n=>n.state==='succeeded').length,5);
    await invoke('collector_job_delete',{request:{id:job.id}});
    cases.unshift(['账期导出','spreadsheet-source',{path:target+token+'.xlsx',sheet:'Sheet1'},names,
      expected.map(row=>Object.fromEntries(['编号','城市','备注'].map((key,i)=>[key,row[i]])))]);
  }
  for(const [title,kind,config,columns,expected] of cases){
    const name='数据源客户端验收 '+title;
    const script=`import json
def main(rows, columns):
    expected = json.loads(${JSON.stringify(JSON.stringify(expected))})
    names = json.loads(${JSON.stringify(JSON.stringify(columns))})
    normalize=lambda value: json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',',':'))
    # Compare each field and JSON type; spreadsheets store numeric cells as doubles.
    def canonical(v):
        if type(v) is float and v.is_integer(): return int(v)
        if isinstance(v,list): return [canonical(x) for x in v]
        if isinstance(v,dict): return {k:canonical(x) for k,x in v.items()}
        return v
    assert columns == names, (columns,names)
    assert len(rows)==len(expected), (len(rows),len(expected))
    assert normalize(canonical(rows))==normalize(canonical(expected)), '字段、顺序、值或类型不一致'
    return {'matched':True, 'checkedRows':len(rows)}
`;
    const mk=(id,kind,label,config,x)=>({id,type:'workflow',position:{x,y:100},data:{kind,label,config}});
    const nodes=[mk('start','start','开始',{},0),mk('src',kind,'输入 '+title,config,245),mk('verify','python','Python 核对',{script,inputs:[{name:'rows',source:'{{src.rows}}'},{name:'columns',source:'{{src.columns}}'}],outputs:[{name:'matched',type:'Boolean'},{name:'checkedRows',type:'Number'}]},490),mk('end','end','结束',{},735)];
    const edges=nodes.slice(1).map((n,i)=>({id:'e'+i,source:nodes[i].id,target:n.id}));
    const job=await invoke('collector_job_save',{input:{name,enabled:false,flow:{flowVersion:1,nodes,edges}}});
    try{
      await page.evaluate(()=>{location.hash='collector';});await page.reload();
      const row = page.locator('.collector-list-workspace tr[data-row-key="'+job.id+'"]');
      await findRow(row);
      await row.getByRole('button',{name:'编辑',exact:true}).click();
      const card=label=>page.locator('.workflow-node-label').filter({hasText:label});
      const panel=page.getByRole('complementary',{name:'节点配置'});
      await card('输入 '+title).click();
      if(title==='账期导出') await page.getByLabel('测试账期',{exact:true}).fill('2026-12-08');
      if(kind==='system-source'){
        const connectionSelect = panel.getByRole('combobox',{name:'数据库连接',exact:true});
        await connectionSelect.fill(connection.name);
        await expect(page.locator('.ant-select-item-option-content:visible').getByText(connection.name,{exact:true}).or(page.locator('.ant-select-item-option-content:visible').filter({hasText:connection.name})).first()).toBeVisible();
        await connectionSelect.press('Enter');
        if(title==='读表'){
          const tableSelect = panel.getByRole('combobox',{name:'数据表',exact:true});
          await tableSelect.fill(table);
          await expect(page.locator('.ant-select-item-option-content:visible').filter({hasText:table}).first()).toBeVisible();
          await tableSelect.press('Enter');
        }else{
          await panel.getByLabel('读取方式',{exact:true}).click();
          await page.locator('.ant-select-dropdown:visible').getByText('SQL 查询',{exact:true}).last().click();
          await panel.locator('.monaco-editor').click();await page.keyboard.press('Control+a');await page.keyboard.insertText(sql);
        }
      }
      await page.getByRole('button',{name:'测试',exact:true}).click();
      const output=page.locator('.workflow-step-output');
      await expect(output).toContainText('成功',{timeout:60000});
      const sampleTable = output.getByRole('table',{name:'节点输出样本'});
      await expect(sampleTable.locator('thead th')).toHaveText(columns);
      await expect(sampleTable.locator('tbody tr')).toHaveCount(Math.min(expected.length,5));
      await output.getByRole('button',{name:'查看 JSON',exact:true}).click();
      const sample=JSON.parse(await output.locator('pre').innerText());
      assert.deepEqual(sample.rows,expected.slice(0,5));assert.deepEqual(sample.columns,columns);
      await output.getByRole('button',{name:'查看表格',exact:true}).click();
      await page.screenshot({path:path.join(dir,title+'-source.png')});
      await card('Python 核对').click();
      await expect(output).toContainText('成功',{timeout:60000});
      const proof=JSON.parse(await output.locator('pre').innerText());
      assert.equal(proof.matched,true);assert.equal(proof.checkedRows,expected.length);
      await page.screenshot({path:path.join(dir,title+'-python.png')});
      results.push({test:title,rows:proof.checkedRows,columns:columns.length,matched:true});
      console.log('PASS',title,proof.checkedRows);
      await page.getByRole('button',{name:'返回流程列表'}).click();
    }finally{await invoke('collector_job_delete',{request:{id:job.id}});}
  }
  await writeFile(path.join(dir,'verification.json'),JSON.stringify({connection:connection.name,table,sql,results},null,2));
}catch(error){
  await page.screenshot({path:path.join(dir,'failure.png')}).catch(()=>{});
  throw error;
}finally{await browser.close();}
