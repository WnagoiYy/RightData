import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import XLSX from '../../client/node_modules/xlsx/xlsx.js';
import { verifyDailyFlow } from './mcp-daily-flow.mjs';

const runtime = new URL('../runtime/mcp-integration/', import.meta.url);
// Windows: start the debug Vite frontend on 1420 and use the project's isolated
// start-integration-server.ps1 -Port 18643 -SessionName mcp-integration, then
// start-native-client.ps1 -BackendSessionFile test/runtime/mcp-integration-session.json.
// Those helpers use the current test binaries and the native debug port 9225.
await mkdir(runtime, {recursive:true});
const sessionFile = process.env.RIGHTDATA_MCP_TEST_SESSION || new URL('../mcp-integration-session.json', runtime);
const debugPort = Number(process.env.RIGHTDATA_MCP_TEST_CDP_PORT || 9225);
assert.ok(Number.isInteger(debugPort) && debugPort > 0 && debugPort <= 65535, 'invalid native debug port');
const session = JSON.parse((await readFile(sessionFile,'utf8')).replace(/^\uFEFF/,''));
assert.equal(session.address,'http://127.0.0.1:18643');
const browser = await chromium.connectOverCDP('http://127.0.0.1:'+debugPort);
const frontendPort = Number(process.env.RIGHTDATA_MCP_TEST_FRONTEND_PORT || 1420);
const page = browser.contexts()[0].pages().find(p=>[`http://localhost:${frontendPort}`,`http://127.0.0.1:${frontendPort}`].includes(new URL(p.url()).origin));
assert.ok(page,'isolated native test window');
const invoke = (command, args={}) => page.evaluate(({command,args})=>window.__TAURI_INTERNALS__.invoke(command,args),{command,args});
const config = async () => (await invoke('mcp_status')).url;
const uid=()=>randomUUID();
const port=Number(process.env.RIGHTDATA_TEST_MCP_PORT || 39281);
const connection={type:'streamableHttp',url:'http://127.0.0.1:'+port+'/mcp'};
const checks=[];
const passed=name=>{checks.push(name);console.log('PASS '+name);};
async function rpc(method,params={},headers={}){
  const res=await fetch(connection.url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',...headers},body:JSON.stringify({jsonrpc:'2.0',id:uid(),method,params})});
  return {status:res.status,reply:await res.json().catch(()=>null)};
}
async function call(name,args={}){
  const {status,reply}=await rpc('tools/call',{name,arguments:args});
  assert.equal(status,200,name);
  if(reply.error || reply.result.isError) throw new Error(name+' '+JSON.stringify(reply.error||reply.result.content));
  return JSON.parse(reply.result.content[0].text);
}
async function tools(){return (await rpc('tools/list')).reply.result.tools.map(t=>t.name);}
async function verifyDeliveredWorkbook(reply, expected) {
  let delivery=reply;
  await expect.poll(async () => {
    if (!delivery.fileUri) delivery=await call('get_job',{id:reply.jobId});
    return Boolean(delivery.fileUri);
  }, {timeout:60000}).toBe(true);
  assert.equal(new URL(delivery.fileUri).protocol,'file:');
  const book=XLSX.read(await readFile(new URL(delivery.fileUri)),{type:'buffer'});
  const rows=XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]],{header:1,raw:false});
  assert.deepEqual(rows,expected);
}
async function login(username,password){
  await invoke('auth_logout').catch(()=>{});
  await page.reload();
  await page.getByPlaceholder('请输入账号或手机号').fill(username);
  await page.getByPlaceholder('请输入密码').fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await expect(page.getByPlaceholder('请输入密码')).toHaveCount(0,{timeout:18000});
}
try {
  await invoke('transport_configure',{request:{serverUrl:session.address,discoveryUrl:null,allowPublicRelay:false}});
  await login(session.username,session.password);
  assert.ok((await tools()).includes('assign_user_roles'),'登录后自动提供当前账号的工具');
  await page.evaluate(()=>{window.location.hash='mcp';});
  await page.getByRole('button',{name:'MCP 连接信息'}).click();
  const initial=await page.getByRole('textbox',{name:'MCP 连接配置'}).inputValue();
  assert.deepEqual(JSON.parse(initial),{mcpServers:{rightdata:connection}});
  await expect(page.getByRole('button',{name:'复制地址'})).toBeVisible();
  await expect(page.getByRole('button',{name:'复制配置'})).toBeVisible();
  await expect(page.getByText(/配对|WorkBuddy/)).toHaveCount(0);
  await page.keyboard.press('Escape');
  assert.equal((await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'integration',version:'1'}})).reply.result.serverInfo.name,'rightdata');
  assert.equal((await rpc('tools/list',{},{Origin:'https://example.invalid'})).status,403);
  assert.equal((await rpc('tools/list',{},{'Content-Type':'text/plain'})).status,415);
  const adminTools=await tools();
  assert.ok(adminTools.includes('assign_user_roles'));
  const legacyHeaders={Authorization:'Bearer obsolete-connector'};
  assert.deepEqual((await rpc('tools/list',{},legacyHeaders)).reply.result.tools.map(t=>t.name),adminTools);
  const upload=(await rpc('tools/list')).reply.result.tools.find(t=>t.name==='upload_file');
  const inbox=upload.inputSchema.properties.attachment.description.match(/复制到 (.+)，再/u)[1];
  const {join}=await import('node:path');
  await writeFile(join(inbox,'运营交接.txt'),'周报已核对');
  const handoff=await call('upload_file',{attachment:'运营交接.txt'});
  assert.equal((await call('read_file',{id:handoff.id})).text,'周报已核对');
  assert.ok((await rpc('tools/call',{name:'upload_file',arguments:{attachment:'../其他文件'}})).reply.error);
  const catalog=JSON.parse(await readFile(new URL('../../client/src-tauri/src/mcp/tools.json',import.meta.url),'utf8'));
  const management=await invoke('mcp_status');
  assert.ok(management.tools.every(t=>typeof t.group==="string" && t.group.length));
  assert.deepEqual(management.tools.map(t=>t.name).sort(),catalog.map(t=>t.name).sort());
  assert.deepEqual(management.tools.filter(t=>t.allowed).map(t=>t.name).sort(),adminTools.slice().sort());
  const routes=new Set((await call('inspect_api')).items.map(op=>op.method.toUpperCase()+' '+op.path));
  for(const tool of catalog.filter(t=>t.path.startsWith('/') && t.name!=='inspect_api')){
    assert.ok(routes.has(tool.method+' /api/v1'+tool.path),'API route for '+tool.name);
  }
  const docs=await call('inspect_api',{path:'/api/v1/health',method:'get'});
  assert.ok(docs.items[0]?.operation);
  assert.ok((await call('service_health')).engine);
  assert.equal(typeof (await call('dacp_status')).saved, 'boolean');
  const link=await call('create_link',{name:'MCP 合成资料',url:'https://example.org/report',tags:['fixture'],rating:3});
  assert.equal((await call('resolve_link',{id:link.id})).url,'https://example.org/report');
  assert.ok((await call('list_links',{search:'MCP 合成资料'})).items.some(item=>item.id===link.id));
  await call('delete_link',{id:link.id});
  const content='合成数据：贵阳\n';
  const file=await call('upload_file',{name:'MCP测试资料.txt',mediaType:'text/plain',contentBase64:Buffer.from(content).toString('base64')});
  assert.ok((await call('list_files',{search:'MCP测试资料'})).items.some(row=>row.id===file.id));
  assert.equal((await call('read_file',{id:file.id})).text,content);
  await call('update_file',{id:file.id,name:'已校验.txt'});
  await call('delete_file',{id:file.id});
  const boundaries=['start','end'].map(kind=>({id:kind,data:{kind}}));
  const flow=await call('save_flow',{id:uid(),name:'MCP 测试草稿',flow:{nodes:boundaries,edges:[{source:'start',target:'end'}]}});
  assert.equal(flow.enabled,false);
  assert.ok((await call('list_flows')).items.some(row=>row.id===flow.id));
  await call('delete_flow',{id:flow.id});
  passed('工具清单对齐服务端路由、查阅资料、管理在线链接与流程草稿');
  passed('通用 MCP 配置仅含地址与类型，本机握手与来源校验通过');
  const db=await call('create_database',{name:'MCP-'+uid()+'.duckdb',password:uid()});
  const daily=await verifyDailyFlow({call,invoke,db,runtime,page,login,session});
  passed('本地编排按指定账期入库，重试无重复，手动云同步与复制独立');
  const table='mcp_orders';
  await call('change_schema',{datasetId:db.id,table,action:'create_table',fieldDefinitions:[
    {name:'id',dataType:'BIGINT',nullable:false,primaryKey:true},{name:'region',dataType:'VARCHAR',nullable:false}
  ],operationId:uid()});
  assert.ok((await call('upload_import_csv',{csv:'id,region\n1,贵阳\n2,遵义\n'})).uploadId);
  const sourceBook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(sourceBook,XLSX.utils.aoa_to_sheet([['说明'],['本页不导入']]),'说明');
  XLSX.utils.book_append_sheet(sourceBook,XLSX.utils.aoa_to_sheet([['id','region'],[1,'贵阳'],[2,'遵义']]),'地区');
  const uploaded=await call('upload_import_excel',{sheet:'地区',contentBase64:XLSX.write(sourceBook,{type:'base64',bookType:'xlsx'})});
  const job=await call('import_data',{datasetId:db.id,table,uploadId:uploaded.uploadId,mode:'append',columns:['id','region'],operationId:uid()});
  let status;
  for(let attempt=0;attempt<100;attempt++){
    status=await call('get_job',{id:job.jobId});
    if(['failed','succeeded','canceled'].includes(status.state))break;
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.equal(status.state,'succeeded',status.error);
  const rows=await call('query_table',{datasetId:db.id,table,fields:['id','region']});
  assert.equal(rows.rows.length,2);
  passed('创建数据库和表、CSV 上传、Excel 指定工作表导入、轮询任务、结构化问数');
  const reportName='联调地区周报-'+uid().slice(0,6);
  const id=uid(), menu=uid(), role=uid(), username='wb-'+uid().slice(0,8),password=uid();
  await call('save_report_config',{id,version:0,name:reportName,operationId:uid(),body:{
    enabled:true,source:{datasetId:db.id,table:daily.table},fields:['id','region'].map(fieldName=>({fieldName,labelName:fieldName,isShow:true,searchType:fieldName==='region'?'文本精确匹配':'无'})),canDownload:true,canSearch:true
  }});
  await call('save_menu_config',{id:menu,name:reportName,version:0,operationId:uid(),body:{enabled:true,resourceId:id,resourceKind:'report'}});
  assert.ok((await call('list_resources',{search:reportName})).items.some(r=>r.resourceId===id));
  assert.equal((await call('query_resource',{id})).rows.length,2);
  const filtered=await call('query_resource',{id,filters:[{field:'region',op:'eq',value:'遵义'}]});
  assert.deepEqual(filtered.rows.map(row=>row.region),['遵义']);
  const newName=reportName+'复核';
  assert.deepEqual(await call('copy_report_config',{sourceName:reportName,newName}),{name:newName});
  await assert.rejects(()=>call('copy_report_config',{sourceName:reportName,newName}));
  const configs=(await call('list_report_configs',{search:reportName})).items;
  assert.deepEqual(configs.find(t=>t.name===newName).body,configs.find(t=>t.id===id).body);
  assert.ok(!(await call('list_resources',{search:newName})).items.length);
  const exportArgs={resourceName:reportName,operationId:uid()};
  const exported=await call('export_report',exportArgs);
  assert.ok(exported.jobId);
  assert.equal((await call('export_report',exportArgs)).jobId,exported.jobId);
  await verifyDeliveredWorkbook(exported,[['id','region'],['1','贵阳'],['2','遵义']]);
  const summary=await call('export_table',{datasetId:db.id,table,fields:[],aggregates:[{function:'count',alias:'row_count'}],operationId:uid()});
  await verifyDeliveredWorkbook(summary,[['row_count'],['2']]);
  passed('按业务名导出报表与汇总，直接回读 MCP 文件');
  passed('保存报表、绑定动态菜单、资源查询、全量导出任务');
  const importLogs = await call('import_logs',{limit:1});
  assert.equal(importLogs.items.length,1);
  assert.equal(importLogs.items[0].action,'submit_import');
  const exportLogs = await call('export_logs',{limit:1});
  assert.equal(exportLogs.items.length,1);
  assert.ok(['submit_export','download'].includes(exportLogs.items[0].action));
  passed('管理员分别分页读取导入和导出日志');
  await call('save_role_config',{id:role,name:username,version:0,operationId:uid(),body:{enabled:true,menuIds:['page:mcp','menu:'+menu],permissions:[]}});
  const user=await call('create_user',{username,password,roleIds:[],permissions:[]});
  await call('assign_user_roles',{id:user.id,expectedRoleIds:[],roleIds:[role]});
  await invoke('auth_logout');
  assert.deepEqual(await tools(),[]);
  assert.deepEqual((await rpc('tools/list',{},legacyHeaders)).reply.result.tools,[]);
  assert.ok((await rpc('tools/call',{name:'query_resource',arguments:{resourceName:reportName}})).reply.error);
  passed('直接创建角色和用户、分配角色，登出后工具列表为空并拒绝业务调用');
  await login(username,password);
  assert.equal(await config(),connection.url);
  assert.equal((await call('query_resource',{resourceName:reportName})).total,2);
  const readerTools=await tools();
  assert.ok(readerTools.includes('query_resource'));
  for(const denied of ['query_table','export_report','drill_report','edit_report_rows','get_job','cancel_job','list_users','assign_user_roles']){
    assert.ok(!readerTools.includes(denied),denied);
    assert.equal((await rpc('tools/call',{name:denied,arguments:{}})).reply.error.code,-32602);
  }
  assert.equal((await call('query_resource',{id})).rows.length,2);
  passed('受限账号查看绑定报表，工具发现和调用均遵循权限');
  const adminLogin=await fetch(session.address+'/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:session.username,password:session.password})}).then(r=>r.json());
  const adminHeaders={Authorization:'Bearer '+adminLogin.data.accessToken,'Content-Type':'application/json'};
  async function changeMenus(menuIds,version){
    const result=await fetch(session.address+'/api/v1/roles/'+role+'/menus',{method:'PUT',headers:adminHeaders,body:JSON.stringify({menuIds,version})}).then(r=>r.json());
    assert.equal(result.code,'ok',result.message);
  }
  await changeMenus(['page:mcp'],1);
  assert.ok(!(await tools()).includes('query_resource'));
  assert.ok((await rpc('tools/call',{name:'query_resource',arguments:{id}})).reply.error);
  await changeMenus(['page:mcp','menu:'+menu],2);
  assert.ok((await tools()).includes('query_resource'));
  const invisible=await rpc('tools/call',{name:'query_resource',arguments:{id:uid()}});
  assert.ok(invisible.reply.error || invisible.reply.result?.isError);
  await changeMenus(['menu:'+menu],3);
  assert.deepEqual(await tools(),[]);
  assert.ok((await rpc('tools/call',{name:'query_resource',arguments:{id}})).reply.error);
  await assert.rejects(()=>invoke('mcp_status'));
  await changeMenus(['page:mcp','menu:'+menu],4);
  assert.deepEqual((await tools()).sort(),readerTools.slice().sort());
  passed('在线撤销与恢复角色菜单沿用同一连接');
  await login(session.username,session.password);
  assert.ok((await tools()).includes('assign_user_roles'));
  // The desktop client batches file-generation events every five minutes.
  await expect.poll(async () => Promise.all([exported,summary].map(async ({jobId}) =>
    (await call('get_job',{id:jobId})).clientReport?.outcome
  )), {timeout:330000,intervals:[1000,5000,10000]}).toEqual(['success','success']);
  passed('切回管理员后核验两项导出的保存记录');
  if (process.env.RIGHTDATA_MCP_TEST_WORKBUDDY==='1') {
    await login(username,password);
    const cfg=await fetch(session.address+'/api/v1/configs?kind=role',{headers:adminHeaders}).then(r=>r.json());
    const selected=cfg.data.items.find(t=>t.id===role);
    const scoped=await fetch(session.address+'/api/v1/configs/'+role,{method:'PUT',headers:{...adminHeaders,'Idempotency-Key':uid()},body:JSON.stringify({kind:'role',name:username,version:selected.version,body:{...selected.body,menuIds:['page:mcp','menu:'+menu,'page:files'],permissions:['data.export','files.write','files.read']}})}).then(r=>r.json());
    assert.equal(scoped.code,'ok',scoped.message);
    await writeFile(new URL('operator-session.json',runtime),JSON.stringify({username,password}));

    await writeFile(new URL('reader-connection.json',runtime),JSON.stringify({mcpServers:{rightdata:connection}}));
  } else {
    await invoke('auth_logout');
  }
  await writeFile(new URL('result.json',runtime),JSON.stringify({checks,adminTools:adminTools.length,readerTools,report:id,reportName,role,menu,exportJob:exported.jobId},null,2));
} finally {
  await browser.close();
}

