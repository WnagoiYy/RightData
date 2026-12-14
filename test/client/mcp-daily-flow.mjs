import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import XLSX from '../../client/node_modules/xlsx/xlsx.js';
import { expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { productReport } from '../../deploy/examples/dacp-daily/product-report.mjs';

async function verifyScheduler({call,datasetName,folder,nodes,edges}) {
  const table='自动调度验证';
  const fieldDefinitions=['id','region'].map(name=>({name,dataType:'VARCHAR',nullable:false}));
  await call('change_schema',{datasetName,table,action:'create_table',operationId:randomUUID(),fieldDefinitions});
  const scheduledNodes=structuredClone(nodes);
  const inbox=new URL('自动调度/',folder);
  await mkdir(inbox);
  scheduledNodes.find(node=>node.data.kind==='text-source').data.config.path=path.join(fileURLToPath(inbox),'家庭室*.csv');
  scheduledNodes.find(node=>node.data.kind==='write').data.config.table=table;
  const job=await call('save_flow',{name:'本机定时重试-'+randomUUID().slice(0,8),flow:{
    flowVersion:1,nodes:scheduledNodes,edges,writeMode:'append',uploadPolicy:'manual',
    schedule:{enabled:true,mode:'daily-until-success',startAt:'00:00',endAt:'23:59',intervalMinutes:1,dateOffsetDays:-1},
  }});
  const logs=async()=>(await call('flow_runs',{id:job.id})).items;
  await call('set_flow_schedule_enabled',{id:job.id,enabled:true});
  try {
    await expect.poll(async()=>(await logs()).some(run=>['failed','waiting'].includes(run.state)),{timeout:50000,intervals:[1500]}).toBe(true);
    assert.equal((await call('query_table',{datasetName,table})).total,0);
    await writeFile(new URL('家庭室样例.csv',inbox),'id,region\nA,贵阳\n');
    await expect.poll(async()=>(await logs()).some(run=>run.state==='succeeded'),{timeout:105000,intervals:[3500]}).toBe(true);
    const runs=await logs();
    const first=runs.find(run=>['failed','waiting'].includes(run.state));
    const success=runs.find(run=>run.state==='succeeded');
    assert.ok(success.slot>first.slot);
    // Leave the scheduler running across one more eligible slot.
    await new Promise(resolve=>setTimeout(resolve,75000));
    assert.equal((await logs()).length,runs.length);
    assert.equal((await call('query_table',{datasetName,table})).total,1);
    const results=new URL('../results/dacp-daily/',import.meta.url);
    await mkdir(results,{recursive:true});
    await writeFile(new URL('scheduler-native.json',results),JSON.stringify({
      period:success.taskdate,first:first.state,second:success.state,slotGapSeconds:success.slot-first.slot,
      rowsWritten:1,subsequentSlotSkipped:true,
    },null,2));
  } finally { await call('set_flow_schedule_enabled',{id:job.id,enabled:false}); }
}

export async function verifyDailyFlow({call,invoke,db,runtime,page,login,session}) {
  const database=(await call('list_datasets')).datasets.find(item=>item.id===db.id);
  assert.ok(database?.name);
  const datasetName=database.name;
  const table='每日地区汇总';
  const operationId=randomUUID();
  await call('change_schema',{datasetName,table,action:'create_table',operationId,fieldDefinitions:[
    {name:'id',dataType:'BIGINT',nullable:false},{name:'region',dataType:'VARCHAR',nullable:false},
  ]});
  const folder=new URL('daily-'+operationId+'/',runtime);
  const dated=new URL('20261123/',folder);
  await mkdir(dated,{recursive:true});
  const flowName='地区日报入库-'+operationId.slice(0,6);
  const parts=[
    ['start',{}],['text-source',{path:fileURLToPath(folder)+'/${taskid}/家庭室*.csv'}],
    ['write',{datasetName,table,mode:'append'}],['end',{}],
  ];
  const nodes=parts.map(([kind,config],i)=>({id:kind,type:'workflow',position:{x:80+i*280,y:100},data:{kind,label:kind,config}}));
  const edges=nodes.slice(1).map((node,i)=>({id:'e'+i,source:nodes[i].id,target:node.id}));
  if (process.env.RIGHTDATA_TEST_PYTHON) await invoke('python_settings_save',{input:{defaultPath:process.env.RIGHTDATA_TEST_PYTHON}});
  const job=await call('save_flow',{name:flowName,flow:{flowVersion:1,nodes,edges,writeMode:'append',uploadPolicy:'manual'}});
  assert.equal(job.scope,'local');
  assert.ok(!(await call('list_flows',{scope:'cloud'})).items.some(j=>j.id===job.id));
  const run=()=>call('run_flow',{flowName,businessDate:'2026-11-23'});
  let before;
  try{before=await run()}catch(error){before={state:'failed',error:String(error)}}
  assert.ok(['failed','waiting'].includes(before.state),JSON.stringify(before));
  assert.equal((await call('query_table',{datasetName,table})).total,0);
  await writeFile(new URL('家庭室样例.csv',dated),'id,region\n1,贵阳\n2,遵义\n');
  assert.equal((await run()).state,'succeeded');
  assert.equal((await run()).state,'already_succeeded');
  const data=await call('query_table',{datasetName,table,fields:['id','region'],orderBy:[{field:'id',direction:'asc'}]});
  assert.deepEqual(data.rows.map(row=>row.region),['贵阳','遵义']);
  const records=await call('flow_runs',{flowName});
  assert.ok(records.items.some(r=>r.state==='succeeded' && r.taskdate==='2026-11-23'));
  const copyText=await call('transfer_flow',{action:'export',flowName});
  const cloned=await call('transfer_flow',{action:'import',text:copyText.text});
  assert.notEqual(cloned.id,job.id);
  assert.equal(cloned.enabled,false);
  await call('transfer_flow',{action:'sync',id:job.id});
  assert.ok((await call('list_flows',{scope:'cloud'})).items.some(j=>j.id===job.id));
  const downloaded=await call('transfer_flow',{action:'download',id:job.id});
  assert.notEqual(downloaded.id,job.id);
  assert.equal(downloaded.enabled,false);
  if(process.env.RIGHTDATA_MCP_TEST_SCHEDULER==='1') await verifyScheduler({call,datasetName,folder,nodes,edges});

  const sql=await readFile(new URL('../../deploy/examples/dacp-daily/channel-metrics.sql',import.meta.url),'utf8');
  const counts=['黔心系','商超','商超活动'].flatMap(product=>['日新增','月新增','日退订','月退订','在订'].map(metric=>product+metric));
  const channelTable='渠道日报';
  await call('change_schema',{datasetName,table:channelTable,action:'create_table',operationId:randomUUID(),fieldDefinitions:[
    ...['账期','渠道口径','city_id'].map(name=>({name,dataType:'VARCHAR',nullable:false})),
    ...counts.map(name=>({name,dataType:'BIGINT',nullable:false})),
  ]});
  const generated=await call('create_daily_import_flow',{name:'渠道日报入库-'+operationId.slice(0,6),datasetName,table:channelTable,
    dsName:'VERTICA_MKT_9Z999_1',dsSchema:'gz999',teamName:'GROUP_MKT_999',sql,readinessField:'op_time',
    readinessSql:"SELECT MAX(op_time) AS op_time FROM int_10059_d WHERE op_time='${taskid}'"});
  assert.equal(generated.scope,'local');
  assert.equal(generated.flow.schedule.mode,'daily-until-success');
  assert.equal(generated.flow.schedule.dateOffsetDays,-1);
  assert.equal(generated.flow.schedule.intervalMinutes,60);
  assert.equal(generated.flow.schedule.startAt,'09:00');
  assert.equal(generated.enabled,false);
  assert.equal(generated.flow.nodes.find(n=>n.data.kind==='write').data.config.datasetId,db.id);
  if(process.env.RIGHTDATA_MCP_LIVE_DATE) {
    assert.ok(process.env.DACP_JSESSIONID,'测试窗口需要已获准的本机 DACP 登录');
    await invoke('dacp_credential_save',{request:{credential:process.env.DACP_JSESSIONID}});
    const date=process.env.RIGHTDATA_MCP_LIVE_DATE;
    const results=new URL('../results/dacp-daily/',import.meta.url);
    await mkdir(results,{recursive:true});
    const template=JSON.parse(await readFile(new URL('../../deploy/examples/dacp-daily/channel-daily.flow.json',import.meta.url),'utf8'));
    const write=template.job.flow.nodes.find(n=>n.data.kind==='write').data.config;
    assert.equal(write.datasetName,'运营日报');
    assert.ok(!write.datasetId);
    write.datasetName=datasetName;
    template.job.name='渠道日报模板验证-'+operationId.slice(0,6);
    const daily=await call('transfer_flow',{action:'import',text:JSON.stringify(template)});
    await assert.rejects(()=>call('run_flow',{flowName:daily.name,businessDate:'2099-01-01'}));
    assert.ok((await call('flow_runs',{flowName:daily.name})).items.some(run=>run.state==='waiting' && run.taskdate==='2099-01-01'));
    assert.equal((await call('query_table',{datasetName,table:channelTable,limit:1})).total,0);
    const res=await call('run_flow',{flowName:daily.name,businessDate:date});
    assert.equal(res.state,'succeeded',res.error);
    const report=await call('query_table',{datasetName,table:channelTable,limit:200});
    assert.ok(report.total>0 && report.total<=200);
    assert.deepEqual(new Set(report.rows.map(row=>row['渠道口径'])),new Set(['全渠道','泛渠道','指定工号']));
    assert.ok(report.rows.every(row=>row['账期']===date.replaceAll('-','')));
    // The baseline was queried separately using each of the original three SQL statements.
    const baseline=JSON.parse(await readFile(new URL('source-check.json',results),'utf8'));
    assert.equal(baseline.date,date,'请先运行 mcp-daily-source.py 生成同账期的源数据基准');
    {
      const lines=report.rows.map(row=>JSON.stringify(Object.fromEntries(
        Object.keys(row).sort().map(key=>[key,row[key]===null?null:String(row[key])])
      ))).sort();
      assert.equal(createHash('sha256').update(lines.join('\n')).digest('hex'),baseline.rowDigest);
      assert.equal(report.total,baseline.sourceRows);
    }
    const retry=await call('run_flow',{flowName:daily.name,businessDate:date});
    assert.equal(retry.state,'already_succeeded');
    assert.equal((await call('query_table',{datasetName,table:channelTable,limit:1})).total,report.total);
    if (process.env.RIGHTDATA_PRODUCT_REPORT_ROOT) {
      const workspace=fileURLToPath(new URL('product-report-'+operationId+'/',runtime));
      const graph=await productReport(process.env.RIGHTDATA_PRODUCT_REPORT_ROOT,workspace);
      const portable=await call('transfer_flow',{action:'import',text:JSON.stringify(graph)});
      const rendered=await call('run_flow',{id:portable.id,businessDate:date});
      const output=rendered.outputs.publish;
      assert.equal(output.validated,true);
      assert.match(await readFile(output.validationReport,'utf8'),/全部通过，可以发布/);
      const workbook=XLSX.read(await readFile(output.path),{type:'buffer'});
      assert.ok(workbook.SheetNames.length>0);
      const filename='发布版_'+date.replaceAll('-','')+'.xlsx';
      const archived=path.join(process.env.RIGHTDATA_PRODUCT_REPORT_ROOT,'06_输出',date.replaceAll('-',''),filename);
      const referenceBytes=await readFile(archived).catch(error=>{
        if(error.code!=='ENOENT') throw error;
        return null;
      });
      if(referenceBytes) {
        const reference=XLSX.read(referenceBytes,{type:'buffer'});
        assert.deepEqual(workbook.SheetNames,reference.SheetNames);
        let cellsChecked=0;
        const differences=[];
        for(const name of reference.SheetNames) {
          const actual=workbook.Sheets[name],expected=reference.Sheets[name];
          assert.deepEqual(actual['!merges'],expected['!merges']);
          const addresses=new Set([...Object.keys(actual),...Object.keys(expected)].filter(k=>!k.startsWith('!')));
          for(const address of addresses) {
            cellsChecked++;
            const cell=sheet=>[sheet[address]?.t,sheet[address]?.v,sheet[address]?.f];
            if(JSON.stringify(cell(actual))!==JSON.stringify(cell(expected))) differences.push(name+'!'+address);
          }
        }
        await writeFile(new URL('report-comparison.json',results),JSON.stringify({date,reference:'原项目同日发布版',sheetNames:workbook.SheetNames,cellsChecked,differences},null,2));
        assert.deepEqual(differences,[]);
      }
      await writeFile(new URL('发布版_'+date.replaceAll('-','')+'.xlsx',results),await readFile(output.path));
      await writeFile(new URL('检验报告.txt',results),await readFile(output.validationReport));
    }
    const reportName='渠道日报-'+operationId.slice(0,6), id=randomUUID(),menu=randomUUID(),role=randomUUID();
    const fields=['账期','渠道口径','city_id',...counts];
    const control=['20000101','筛选验证','测试',...counts.map(()=>0)];
    const uploaded=await call('upload_import_csv',{csv:[fields.join(','),control.join(',')].join('\n')+'\n'});
    const imported=await call('import_data',{datasetName,table:channelTable,columns:fields,mode:'append',uploadId:uploaded.uploadId,operationId:randomUUID()});
    await expect.poll(async()=>(await call('get_job',{id:imported.jobId})).state,{timeout:30000}).toBe('succeeded');
    await call('save_report_config',{id,name:reportName,version:0,operationId:randomUUID(),body:{
      enabled:true,source:{datasetId:db.id,table:channelTable},canSearch:true,canDownload:true,
      fields:fields.map(fieldName=>({fieldName,labelName:fieldName,isShow:true,searchType:fieldName==='账期'?'文本精确匹配':'无',searchFunc:'精确'})),
    }});
    await call('save_menu_config',{id:menu,name:reportName,version:0,operationId:randomUUID(),body:{enabled:true,resourceId:id,resourceKind:'report'}});
    await call('save_role_config',{id:role,name:reportName+'查看',version:0,operationId:randomUUID(),body:{enabled:true,menuIds:['page:mcp','menu:'+menu],permissions:['data.export']}});
    const username='daily-'+operationId.slice(0,8),password=randomUUID();
    const viewer=await call('create_user',{username,password,roleIds:[],permissions:[]});
    await call('assign_user_roles',{id:viewer.id,expectedRoleIds:[],roleIds:[role]});
    await login(username,password);
    await page.evaluate(menu=>{window.location.hash='resource:'+menu},menu);
    await expect(page.getByText('渠道口径',{exact:true}).first()).toBeVisible({timeout:30000});
    await expect(page.getByRole('button',{name:/导出/}).first()).toBeEnabled();
    const filters=[{field:'账期',op:'eq',value:date.replaceAll('-','')}];
    assert.equal((await call('query_resource',{resourceName:reportName})).total,report.total+1);
    assert.equal((await call('query_resource',{resourceName:reportName,filters})).total,report.total);
    assert.equal((await call('query_resource',{resourceName:reportName,filters:[{field:'账期',op:'eq',value:'20990101'}]})).total,0);
    await assert.rejects(()=>call('run_flow',{id:daily.id,businessDate:date}));
    let delivery=await call('export_report',{resourceName:reportName,filters});
    const jobId=delivery.jobId;
    await expect.poll(async()=>{
      if(!delivery.fileUri) delivery=await call('get_job',{id:jobId});
      return Boolean(delivery.fileUri);
    },{timeout:60000}).toBe(true);
    const bytes=await readFile(new URL(delivery.fileUri));
    const book=XLSX.read(bytes,{type:'buffer'});
    const cells=XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]],{header:1});
    assert.equal(cells.length,report.total+1);
    assert.ok(cells.slice(1).every(row=>String(row[cells[0].indexOf('账期')])===date.replaceAll('-','')));
    await writeFile(new URL('渠道日报_'+date.replaceAll('-','')+'.xlsx',results),bytes);
    await writeFile(new URL('delivery-check.json',results),JSON.stringify({date,rows:report.total,menu:reportName,scopeCount:3,replay:retry.state,readerCanRun:false,clientMenuOpened:true,excludedOtherPeriodRows:1,exportedRows:cells.length-1},null,2));
    await login(session.username,session.password);
  }
  return {table};
}
