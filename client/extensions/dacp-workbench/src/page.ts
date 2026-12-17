import {dateValues,defaultDate,expandDates} from './dates';
import {AuthenticationError,executeOnMarket,type NativeResponse,type NativeResult} from './engine';
import {checkOptions,defaults} from './listagg';
import {DEFAULT_QUERY_LIMIT,queryLimit} from './query-limit';
import {mountShell} from './shell';
import {mountResultTabs} from './result-tabs';
import {mountAiEditor} from './ai-editor';
import {executeAiTool,type ToolCall} from './ai-tools';
import {collectSavedSql} from './sql-archive';
import {groupSavedSql,savedSqlTooltip} from './saved-sql';
import {defaultSavePrefix,normalizeSavePrefix,prefixSqlDescription} from './save-prefix';
import styleText from './style.css?inline';
import type {Context,LocalState,QueryTable,Rpc,SqlEntry,Workspace} from './types';

// Legacy Vue/CodeMirror are owned by DACP; keep all untyped access in this adapter.
type Legacy=Record<string,any>;
const uid=()=>Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join('');
const element=<K extends keyof HTMLElementTagNameMap>(tag:K,cls='',text='')=>{const e=document.createElement(tag);e.className=cls;e.textContent=text;return e;};
function button(text:string,action:()=>void|Promise<void>,cls=''){
  const b=element('button',cls,text);b.type='button';b.addEventListener('click',()=>{void Promise.resolve(action()).catch(e=>console.error('[DACP SQL 工作台]',e instanceof Error?e.message:'操作失败'));});return b;
}
export async function startPage(){
  const win=window as unknown as Legacy;
  if(location.origin!=='http://135.10.141.31:9000'||!location.pathname.startsWith('/dacp/dataquery/data_query'))return;
  if(win.__DACP_PLUS__)return;
  let vm:Legacy|undefined;
  for(let i=0;i<120;i++){
    vm=(document.querySelector('#main') as unknown as Legacy)?.__vue__;
    if(vm?.tabData?.length&&win.axios&&vm.elxDsData?.dsName)break;
    await new Promise(r=>setTimeout(r,250));
  }
  if(!vm?.tabData?.length||!win.axios)return;
  const app=vm;
  const scope=[location.origin,String(win.gUserId||win.gMemberName||''),String(win.gTeamName||'')].join('/');
  const pending=new Map<string,{resolve:(v:any)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const receive=(event:MessageEvent)=>{
    if(event.source!==window||event.origin!==location.origin||event.data?.channel!=='dacp-plus-response-v1')return;
    const p=pending.get(event.data.id);if(!p)return;clearTimeout(p.timer);pending.delete(event.data.id);
    if(event.data.error)p.reject(new Error(event.data.error));else p.resolve(event.data.data);
  };
  window.addEventListener('message',receive);
  const rpc:Rpc=(action,data)=>new Promise((resolve,reject)=>{
    const id=uid(),timer=setTimeout(()=>{pending.delete(id);reject(new Error('扩展未响应，请刷新页面后重试'));},60000);
    pending.set(id,{resolve,reject,timer});window.postMessage({channel:'dacp-plus-request-v1',id,scope,action,data},location.origin);
  });
  let local:LocalState;
  try{local=await rpc<LocalState>('load');}catch(e){window.removeEventListener('message',receive);console.error('[DACP SQL 工作台]',e);return;}
  const defaultPrefix=defaultSavePrefix(String(win.gMember?.user?.name||win.gMember?.userName||''));
  let savePrefix=normalizeSavePrefix(local.savePrefix||defaultPrefix);
  let selectedDate=local.workspace?.date||'',restoring=false,ready=false,disposed=false,nextMode:'normal'|'listagg'='normal',authExpired=false;
  let listaggOptions={...defaults,limit:DEFAULT_QUERY_LIMIT},serverEntries:SqlEntry[]=[],serverLoading=false;
  const expandedFolders=new Set<string>();
  let search='';
  let resultPageSize=local.workspace?.resultPageSize||50;
  const runningQueries=new Map<string,{mode:'normal'|'listagg';cancelled:boolean;reqKey:unknown}>();
  const tabStatuses=new Map<string,{text:string;error:boolean}>();
  const resultCache=new Map<string,{tables:(QueryTable|undefined)[];results:NativeResult[];sql:string;mode:string;limit:number}>();
  const cleanups:(()=>void)[]=[];
  const layoutWatches=new Map<HTMLElement,()=>void>();
  const fixLayout=(node:HTMLElement)=>{const layout=(node as unknown as Legacy).__vue__,height=node.getBoundingClientRect().height;if(layout&&height>0&&Math.abs(layout.currentHeight-height)>.5)layout.currentHeight=height;};
  const layoutResize=new ResizeObserver(entries=>{for(const entry of entries)fixLayout(entry.target as HTMLElement);});
  cleanups.push(()=>{layoutResize.disconnect();for(const stop of layoutWatches.values())stop();});
  const style=element('style');style.textContent=styleText;document.head.append(style);cleanups.push(()=>style.remove());
  const context=():Context=>({dsName:String(app.elxDsData.dsName||''),dsSchema:String(app.elxDsData['schema_'+app.elxDsParam.env]||''),env:String(app.elxDsParam.env),runEnv:String(app.runEnv),queueName:app.elxDsData['queue_'+app.elxDsParam.env]||undefined,teamName:String(win.gTeamName||'')});
  const active=()=>app.tabObj[app.tabActiveIndex] as Legacy|undefined;
  const cm=(name=app.tabActiveIndex)=>app.$refs['codemirror'+name]?.[0]?.codemirror as Legacy|undefined;
  const sql=()=>String(cm()?.getSelection()||cm()?.getValue()||active()?.runSql||'');
  const snapshot=():Workspace=>({tabs:app.tabData.map((t:Legacy)=>({name:t.name,title:t.title,sql:String(cm(t.name)?.getValue()??t.runSql??''),cursor:cm(t.name)?.getCursor(),limit:t.limit,ai:t.dplusAi})),active:app.tabActiveIndex,context:context(),date:selectedDate,resultPageSize,updatedAt:Date.now()});
  function status(text:string,error=false,name=app.tabActiveIndex){tabStatuses.set(name,{text,error});updateBars();}
  async function cache(){
    if(!ready||restoring||disposed)return;
    try{await rpc('cache',snapshot());}
    catch(e){status(e instanceof Error?e.message:'缓存失败',true);}
  }
  let cacheTimer:ReturnType<typeof setTimeout>|undefined;
  function scheduleCache(){clearTimeout(cacheTimer);cacheTimer=setTimeout(()=>void cache(),350);}
  cleanups.push(()=>clearTimeout(cacheTimer));
  const tick=()=>new Promise<void>(r=>app.$nextTick(r));
  // The result table has its own pagination, independent of the query row limit.
  const tableOptions=win.Vue?.options.components['table-editor']?.options;
  if(tableOptions){
    const originalData=tableOptions.data,originalSizeChange=tableOptions.methods.handleSizeChange;
    const rememberedData=function(this:Legacy,...args:unknown[]){
      const data=originalData.apply(this,args);
      if(this.type==='table'&&data.filter){data.filter.pageSize=resultPageSize;data.filter.pageNum=1;data.filter.totalPages=Math.ceil(data.filter.total/resultPageSize);}
      return data;
    };
    const rememberedSizeChange=function(this:Legacy,value:number){
      if(this.type==='table'&&[50,100,200,500,1000].includes(Number(value))){resultPageSize=Number(value);void cache();this.filter.pageNum=1;}
      return originalSizeChange.call(this,value);
    };
    tableOptions.data=rememberedData;tableOptions.methods.handleSizeChange=rememberedSizeChange;
    cleanups.push(()=>{tableOptions.data=originalData;tableOptions.methods.handleSizeChange=originalSizeChange;});
  }
  const originalSave=app.save;
  const resultTabs=mountResultTabs(app,win.Vue,updateBars);cleanups.push(resultTabs.dispose);
  const originalSaveQuery=app.saveQuery;
  app.save=function(...args:unknown[]){app.saveForm.sqlComment=prefixSqlDescription(String(active()?.title||''),savePrefix);return originalSave.apply(app,args);};
  app.saveQuery=function(...args:unknown[]){app.saveForm.sqlComment=prefixSqlDescription(String(app.saveForm.sqlComment||''),savePrefix);return originalSaveQuery.apply(app,args);};
  cleanups.push(()=>{app.save=originalSave;app.saveQuery=originalSaveQuery;});
  const template={...app.tabData[0]};
  function newTab(name:string,title:string,source:string,index:number){
    return {...template,name,title,index,runSql:source,execSql:undefined,results:[],logs:[],reqKey:null,execShow:true,interruptShow:false,execSuccess:true,execTime:'执行时间: 0 秒',tableActiveName:'0',activeTabIndex:'result',edit:false,limit:DEFAULT_QUERY_LIMIT};
  }
  async function restore(workspace:Workspace){
    if(!workspace.tabs.length)return;
    restoring=true;
    try{
      const tabs=workspace.tabs.map((t,i)=>({...newTab('query'+(i+1),t.title,t.sql,i+1),limit:t.limit??DEFAULT_QUERY_LIMIT,dplusAi:t.ai}));
      app.tabData=tabs;app.tabObj=Object.fromEntries(tabs.map(t=>[t.name,t]));app.queryIndex=tabs.map(t=>t.index);
      selectedDate=workspace.date||'';
      const index=Math.max(0,workspace.tabs.findIndex(t=>t.name===workspace.active));
      app.tabActiveIndex=tabs[index]!.name;await tick();await tick();
      workspace.tabs.forEach((t,i)=>{const editor=cm(tabs[i]!.name);if(editor&&t.cursor)editor.setCursor(t.cursor);});
      app.resize();
      const same=context().dsName===workspace.context.dsName&&context().dsSchema===workspace.context.dsSchema;
      if(!same)status('当前数据源与缓存不同，请核对',true);
    }finally{restoring=false;}
  }
  async function openEntry(entry:SqlEntry){
    const index=Math.max(0,...app.queryIndex)+1,name='query'+index;
    const tab=newTab(name,entry.title||`query[${index}]`,entry.sql,index);
    app.queryIndex.push(index);app.$set(app.tabObj,name,tab);app.tabData.push(tab);app.tabActiveIndex=name;
    if(entry.date)selectedDate=entry.date;
    await tick();await tick();cm(name)?.focus();app.resize();await cache();
    if(entry.context.dsName&&entry.context.dsName!==context().dsName)status('已打开 SQL，当前数据源与历史记录不同，请核对',true);
    else status('');
  }
  function modal(title:string){
    const dialog=element('dialog','dplus-dialog'),head=element('header'),heading=element('h2','',title),body=element('div','dplus-dialog-body'),foot=element('footer');
    const prior=document.activeElement as HTMLElement|null;
    head.append(heading,button('关闭',()=>dialog.close()));dialog.append(head,body,foot);document.body.append(dialog);
    dialog.addEventListener('close',()=>{dialog.remove();prior?.focus();},{once:true});
    // Native DACP's document handler blocks Enter globally; dialogs own their keyboard input.
    dialog.addEventListener('keydown',e=>e.stopPropagation());dialog.showModal();return {dialog,body,foot};
  }
  function dateDialog(){
    const m=modal('日期变量'),row=element('div','dplus-date-row'),label=element('label','','基准日期'),date=element('input'),mode=element('span'),filter=element('input','dplus-variable-filter'),vars=element('div','dplus-variables'),preview=element('textarea','dplus-preview'),error=element('div','dplus-error');
    date.type='date';date.value=selectedDate||defaultDate();date.id='dplus-date';label.htmlFor=date.id;
    filter.placeholder='搜索变量名或日期';filter.setAttribute('aria-label','搜索日期变量');preview.readOnly=true;preview.setAttribute('aria-label','替换后 SQL 预览');
    let draft=selectedDate;
    const render=()=>{
      mode.textContent=draft?'固定日期':'自动使用北京时间昨天';vars.replaceChildren();error.textContent='';
      try{
        const expanded=expandDates(sql(),draft);preview.value=expanded.sql;
        const values=dateValues(expanded.date);
        for(const [key,value] of Object.entries(values).filter(([k,v])=>(k+' '+v).toLowerCase().includes(filter.value.toLowerCase()))){
          const b=button('${'+key+'}',()=>{cm()?.replaceSelection('${'+key+'}');m.dialog.close();void cache();});b.title='插入变量';b.append(element('span','',value));vars.append(b);
        }
      }catch(e){preview.value='';error.textContent=e instanceof Error?e.message:'日期无效';}
    };
    date.addEventListener('change',()=>{draft=date.value;render();});filter.addEventListener('input',render);
    row.append(label,date,button('昨天',()=>{draft='';date.value=defaultDate();render();}),mode);
    m.body.append(row,filter,vars,preview,error);
    m.foot.append(button('复制预览',async()=>{if(error.textContent)return;await rpc('copyText',{text:preview.value});status('已复制替换后 SQL');}),button('应用',async()=>{if(error.textContent)return;selectedDate=draft;await cache();updateBars();m.dialog.close();}));render();
  }
  function listaggDialog(){
    const m=modal('设置'),error=element('div','dplus-error');
    m.dialog.classList.add('dplus-settings-dialog');m.foot.remove();
    const separators=element('div','dplus-separators');
    const rowSep=element('input'),colSep=element('input');
    const show=(s:string)=>s==='\x1e'?'\\x1e':s==='\x1f'?'\\x1f':s;
    for(const [label,input] of [['行分隔符',rowSep],['列分隔符',colSep]] as const){const r=element('label','',label);input.readOnly=true;input.setAttribute('aria-label',label);r.append(input);separators.append(r);}
    const syncSeparators=()=>{
      rowSep.value=show(listaggOptions.rowSeparator);colSep.value=show(listaggOptions.columnSeparator);
      toggleSeparators.textContent=listaggOptions.rowSeparator==='\x1e'?'| / `':'RS / US';
      toggleSeparators.title=listaggOptions.rowSeparator==='\x1e'?'切换为竖线 / 反引号':'切换为 RS / US 控制字符';
      toggleSeparators.setAttribute('aria-label',toggleSeparators.title);
    };
    const toggleSeparators=button('',()=>{
      const control=listaggOptions.rowSeparator!=='\x1e';
      const next={...listaggOptions,rowSeparator:control?'\x1e':'|',columnSeparator:control?'\x1f':'`'};
      checkOptions(next);listaggOptions=next;syncSeparators();updateBars();
    });
    syncSeparators();separators.append(toggleSeparators);
    const prefixLabel=element('label','dplus-save-prefix','保存前缀'),prefixInput=element('input');
    prefixInput.value=savePrefix;prefixInput.maxLength=199;prefixInput.placeholder=defaultPrefix;prefixInput.title='留空使用当前用户名';prefixInput.setAttribute('aria-label','保存前缀');
    prefixInput.addEventListener('change',()=>{
      const normalized=normalizeSavePrefix(prefixInput.value)||defaultPrefix;
      prefixInput.value=normalized;savePrefix=normalized;
      void rpc('savePrefix',{prefix:normalized}).then(()=>{error.textContent='';}).catch(e=>{const message=e instanceof Error?e.message:'保存前缀失败';error.textContent=message;if(!m.dialog.isConnected)status(message,true);});
    });
    prefixLabel.append(prefixInput);separators.append(prefixLabel);
    const frame=element('iframe','dplus-ai-settings');frame.title='AI 设置';
    m.body.append(separators,error,frame);
    void rpc<string>('aiSettings').then(url=>{if(m.dialog.isConnected)frame.src=url;}).catch(e=>{error.textContent=e instanceof Error?e.message:'设置加载失败';});
  }
  const sidebar=element('aside','dplus-sidebar');sidebar.setAttribute('aria-label','已保存 SQL');
  const sidebarHead=element('div','dplus-sidebar-head'),searchBox=element('div','dplus-search'),searchInput=element('input'),list=element('div','dplus-list'),sidebarStatus=element('div','dplus-sidebar-status');
  function collapse(value:boolean){document.documentElement.classList.toggle('dplus-collapsed',value);window.dispatchEvent(new Event('resize'));app.resize();}
  const loadButton=button('加载',()=>loadServer());
  const downloadSqlButton=button('下载',downloadSavedSql);downloadSqlButton.title='下载全部已保存 SQL（ZIP）';
  const sidebarTitle=element('span','dplus-sidebar-title'),helpWrap=element('span','dplus-saved-help-wrap'),help=button('?',()=>{},'dplus-saved-help');
  const helpTip=element('span','dplus-saved-tip','自动加载全部已保存 SQL。\n按名称中第一个半角横线（-）前的内容分文件夹；没有横线或前缀为空的归入“其他”。\n文件名保留完整名称。\n悬停文件名显示“用户名-操作时间”。\n搜索会展开匹配的文件夹。');
  helpTip.id='dplus-saved-rules';helpTip.setAttribute('role','tooltip');
  help.setAttribute('aria-label','已保存 SQL 分组规则');help.setAttribute('aria-describedby',helpTip.id);
  helpWrap.append(help,helpTip);sidebarTitle.append(element('span','','已保存 SQL'),helpWrap);
  sidebarHead.append(sidebarTitle,downloadSqlButton,loadButton,button('收起',()=>collapse(true),'dplus-icon'));
  searchInput.placeholder='搜索名称';searchInput.setAttribute('aria-label','搜索已保存 SQL');searchInput.addEventListener('input',()=>{search=searchInput.value;renderList();});
  searchBox.append(searchInput);sidebar.append(sidebarHead,searchBox,list,sidebarStatus);document.body.append(sidebar);
  sidebar.addEventListener('keydown',event=>{if(event.key==='Enter')event.stopPropagation();});
  const reopen=button('已保存 SQL',()=>collapse(false),'dplus-reopen');document.body.append(reopen);
  document.documentElement.classList.add('dplus-on');
  function renderList(){
    const term=search.trim(),groups=groupSavedSql(serverEntries,term);
    list.replaceChildren();
    if(!groups.length)list.append(element('div','dplus-empty',serverLoading?'正在加载…':term?'暂无匹配记录':'暂无已保存 SQL'));
    for(const [name,entries] of groups){
      const folder=element('details','dplus-folder'),heading=element('summary'),icon=element('span','dplus-folder-icon');
      icon.innerHTML='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 7V5h7l2 3h9v12H3Z"/></svg>';
      heading.append(icon,element('span','dplus-folder-name',name),element('span','dplus-folder-count',String(entries.length)));
      folder.open=!!term||expandedFolders.has(name);folder.append(heading);
      folder.addEventListener('toggle',()=>{if(!term&&folder.isConnected){if(folder.open)expandedFolders.add(name);else expandedFolders.delete(name);}});
      for(const entry of entries){
      const open=button(entry.title||'未命名 SQL',()=>openEntry(entry),'dplus-entry-open');
      open.title=savedSqlTooltip(entry.userName||'',entry.operationTime||'');
      const row=element('div','dplus-saved-row'),remove=button('',()=>confirmDelete(entry),'dplus-entry-delete');
      remove.title='删除已保存 SQL';remove.setAttribute('aria-label',`删除 ${entry.title||'未命名 SQL'}`);remove.disabled=!entry.deleteKey;
      remove.innerHTML='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 10v7m4-7v7"/></svg>';
      row.append(open,remove);folder.append(row);
      }
      list.append(folder);
    }
  }
  function confirmDelete(entry:SqlEntry){
    if(!entry.deleteKey)return;
    const m=modal('删除已保存 SQL'),error=element('div','dplus-error');
    m.body.append(element('p','',`确定删除“${entry.title||'未命名 SQL'}”？`),error);
    const cancel=button('取消',()=>m.dialog.close()),confirm=button('删除',async()=>{
      confirm.disabled=true;cancel.disabled=true;error.textContent='';
      try{
        if(authExpired)throw new AuthenticationError('登录已失效，请重新登录');
        const response=await win.axios.post('/dacp/dataquery/deleteComment',[entry.deleteKey]);
        if(typeof response.data==='string'||response.request?.responseURL?.includes('/login'))throw new AuthenticationError('登录已失效，请重新登录');
        if(!response.data?.success)throw new Error(response.data?.msg||'删除失败');
        serverEntries=serverEntries.filter(e=>e.id!==entry.id);renderList();m.dialog.close();void loadServer();
      }catch(e){if(e instanceof AuthenticationError)authExpired=true;error.textContent=e instanceof Error?e.message:'删除失败';confirm.disabled=false;cancel.disabled=false;}
    },'dplus-delete-confirm');
    m.foot.append(cancel,confirm);
  }
  async function downloadSavedSql(){
    if(downloadSqlButton.disabled)return;downloadSqlButton.disabled=true;
    try{
      if(authExpired)throw new AuthenticationError('登录已失效，请重新登录');
      const entries=await collectSavedSql(async page=>{
        const response=await win.axios.get('/dacp/dataquery/queryComment',{params:{dsName:'',tableName:'',sqlComment:'',daterange:'',teamName:win.gTeamName,startTime:'',endTime:'',pageNum:page,pageSize:50,total:50}});
        if(typeof response.data==='string'||response.request?.responseURL?.includes('/login'))throw new AuthenticationError('登录已失效，请重新登录');
        const data=response.data?.comments;
        if(!response.data?.success||!Array.isArray(data?.content))throw new Error('已保存 SQL 加载失败');
        return {entries:data.content.map((r:Legacy)=>({title:String(r.sqlComment||'未命名'),sql:String(r.runSql||'')})),total:data.totalElements,last:data.last===true};
      },(count,total)=>{sidebarStatus.textContent=`正在下载 ${count} / ${total}`;});
      if(!entries.length){sidebarStatus.textContent='暂无已保存 SQL';return;}
      await rpc('exportSqlZip',{entries});sidebarStatus.textContent=`已下载 ${entries.length} 个 SQL 文件`;
    }catch(e){if(e instanceof AuthenticationError)authExpired=true;sidebarStatus.textContent=e instanceof Error?e.message:'下载失败';}
    finally{downloadSqlButton.disabled=false;}
  }
  async function fetchSaved(){
    if(authExpired)throw new AuthenticationError('登录已失效，请重新登录');
    return collectSavedSql<SqlEntry>(async page=>{
      const response=await win.axios.get('/dacp/dataquery/queryComment',{params:{dsName:'',tableName:'',sqlComment:'',daterange:'',teamName:win.gTeamName,startTime:'',endTime:'',pageNum:page,pageSize:50,total:50}});
      if(typeof response.data==='string'||response.request?.responseURL?.includes('/login'))throw new AuthenticationError('登录已失效，请重新登录');
      if(!response.data?.success||!Array.isArray(response.data.comments?.content))throw new Error(response.data?.msg||'已保存 SQL 加载失败');
      const comments=response.data.comments;
      const entries=comments.content.map((r:Legacy,i:number):SqlEntry=>({id:`server:${r.name||''}:${r.saveTime||''}:${page}:${i}`,title:String(r.sqlComment||'SQL 查询'),sql:String(r.runSql||''),userName:String(r.user?.name||''),operationTime:String(r.saveTimeStr||''),time:typeof r.saveTime==='number'?r.saveTime:Date.parse(r.saveTimeStr||r.saveTime),date:'',context:{dsName:String(r.dataSource?.dsName||r.dataSource?.name||r.name||''),dsSchema:String(r.dsSchema||''),env:'prod',runEnv:context().runEnv},deleteKey:typeof r.name==='string'&&typeof r.dsSchema==='string'&&(typeof r.userId==='string'||typeof r.userId==='number')&&typeof r.teamName==='string'&&typeof r.sqlComment==='string'?{name:r.name,dsSchema:r.dsSchema,userId:r.userId,teamName:r.teamName,sqlComment:r.sqlComment}:undefined}));
      return {entries,total:comments.totalElements,last:comments.last===true};
      });
  }
  async function loadServer(){
    if(serverLoading)return;if(authExpired){sidebarStatus.textContent='登录已失效，请重新登录';return;}
    serverLoading=true;loadButton.disabled=true;sidebarStatus.textContent='';renderList();
    try{
      serverEntries=await fetchSaved();
      sidebarStatus.textContent='';
    }catch(e){if(e instanceof AuthenticationError)authExpired=true;sidebarStatus.textContent=e instanceof Error?e.message:'网页历史加载失败';}
    finally{serverLoading=false;loadButton.disabled=false;renderList();}
  }
  const toolbarMap=new Map<HTMLElement,{bar:HTMLElement;nativeItem:HTMLElement;state:HTMLElement;resultSql:HTMLElement;copy:HTMLButtonElement[];primary:HTMLButtonElement;native:HTMLButtonElement;date:HTMLButtonElement}>();
  const initializedTabs=new WeakSet<object>();
  function currentTable(){
    const tab=active(),result=resultCache.get(app.tabActiveIndex);if(!tab||!result)return;
    const index=result.results.findIndex(r=>r.id===tab.tableActiveName);return result.tables[index];
  }
  function currentResultSql(){
    const tab=active(),result=resultCache.get(app.tabActiveIndex);if(!tab||!result||tab.execShow===false)return '';
    const selected=result.results.find(r=>r.id===tab.tableActiveName);
    return typeof selected?.runSql==='string'&&selected.runSql.trim()?selected.runSql:result.sql;
  }
  async function copy(mode:'data'|'all'){
    const name=app.tabActiveIndex;
    const table=currentTable();if(!table){status('先执行查询',true);return;}
    try{await rpc('copy',{table,headers:mode==='all',onlyHeaders:false});status(`已复制 ${table.rows.length} 行`,false,name);}catch(e){status(e instanceof Error?e.message:'复制失败',true,name);}
  }
  async function exportExcel(){
    const name=app.tabActiveIndex;
    const table=currentTable();if(!table){status('先执行查询',true);return;}
    status('正在生成 Excel…');
    try{await rpc('xlsx',{table,name:(active()?.title||'查询结果')+'_'+new Date().toISOString().slice(0,10)});status(`已导出 ${table.rows.length} 行`,false,name);}catch(e){status(e instanceof Error?e.message:'导出失败',true,name);}
  }
  const originalExec=app.exec;
  const originalInterrupt=app.interruptQuery;
  app.interruptQuery=function(tab:Legacy,...args:unknown[]){
    if(!tab)return;
    const run=runningQueries.get(tab.name);if(run)run.cancelled=true;
    const value=originalInterrupt.call(app,tab,...args);
    if(run){tab.reqKey='cancelled-'+String(run.reqKey);runningQueries.delete(tab.name);status('已请求中断',false,tab.name);}
    updateBars();return value;
  };
  cleanups.push(()=>{app.interruptQuery=originalInterrupt;});
  function queryButton(mode:'normal'|'listagg'){
    const tab=active();if(!tab)return;
    if(tab.execShow===false){if(runningQueries.get(tab.name)?.mode===mode)app.interruptQuery(tab,app.tabData.indexOf(tab));return;}
    runQuery(mode,[tab,app.tabData.indexOf(tab)]);
  }
  function runQuery(mode:'normal'|'listagg',args:unknown[]){
    const tab=active();if(!tab||tab.execShow===false||ai.busy(tab))return;
    try{queryLimit(tab.limit,mode);}catch(e){status(e instanceof Error?e.message:'查询条数无效',true);return;}
    nextMode=mode;
    try{return originalExec.apply(app,args);}finally{nextMode='normal';}
  }
  const defaultExec=(...args:unknown[])=>runQuery('normal',args);
  app.exec=defaultExec;
  cleanups.push(()=>{if(app.exec===defaultExec)app.exec=originalExec;});
  function updateBars(){
    const {text:statusText,error:statusError}=tabStatuses.get(app.tabActiveIndex)||{text:'',error:false};
    const resultSql=currentResultSql(),oneLine=resultSql.replace(/\s+/g,' ').trim();
    for(const [form,v] of toolbarMap){
      if(v.state.textContent!==statusText)v.state.textContent=statusText;v.state.title=statusText;v.state.dataset.error=String(statusError);
      if(v.resultSql.textContent!==oneLine)v.resultSql.textContent=oneLine;v.resultSql.title=resultSql;
      const result=currentTable();v.copy.forEach(b=>b.disabled=!result);
      const busy=active()?.execShow===false,mode=runningQueries.get(app.tabActiveIndex)?.mode||'listagg';
      for(const [control,kind,label] of [[v.primary,'listagg','不限行查询(单SQL)'],[v.native,'normal','执行查询']] as const){
        const stopping=busy&&mode===kind,text=stopping?'中断查询':label;
        if(control.textContent!==text)control.textContent=text;
        control.disabled=(busy&&!stopping)||ai.busy(active());control.classList.toggle('dplus-query-stop',stopping);
        control.title=stopping?'中断当前查询':kind==='listagg'?'单条 SQL，按查询条数获取结果':'执行查询（F8），最多 20 条';
      }
      const dateText=selectedDate?selectedDate.slice(5):'日期变量';if(v.date.textContent!==dateText)v.date.textContent=dateText;
    }
  }
  function mountBars(){
    if(disposed)return;
    for(const node of document.querySelectorAll<HTMLElement>('.elx-row-resize-layout'))if(!layoutWatches.has(node)){
      const component=(node as unknown as Legacy).__vue__;if(component){layoutResize.observe(node);layoutWatches.set(node,component.$watch('currentHeight',()=>fixLayout(node)));fixLayout(node);}
    }
    for(const [node,stop] of layoutWatches)if(!node.isConnected){stop();layoutResize.unobserve(node);layoutWatches.delete(node);}
    const names=new Set<string>(app.tabData.map((t:Legacy)=>t.name));
    for(const name of tabStatuses.keys())if(!names.has(name)){tabStatuses.delete(name);resultCache.delete(name);}
    for(const tab of app.tabData){if(!initializedTabs.has(tab)){initializedTabs.add(tab);if(tab.limit==null||tab.limit==='')app.$set(tab,'limit',DEFAULT_QUERY_LIMIT);app.$set(tab,'limitDesc','查询条数');}}
    for(const form of document.querySelectorAll<HTMLElement>('.toolbar > form')){
      const mounted=toolbarMap.get(form);if(mounted&&form.contains(mounted.bar)&&form.contains(mounted.nativeItem))continue;mounted?.bar.remove();mounted?.nativeItem.remove();form.classList.add('dplus-actions-host');
      const control=(text:string,action:()=>void|Promise<void>)=>button(text,action,'el-button el-button--default');
      const bar=element('div','dplus-bar'),primary=control('不限行查询(单SQL)',()=>queryButton('listagg')),native=control('执行查询',()=>queryButton('normal')),date=control('日期变量',dateDialog),state=element('span','dplus-status');state.setAttribute('role','status');native.classList.add('dplus-query-primary');
      const copyData=control('复制数据',()=>copy('data')),copyAll=control('复制数据（含表头）',()=>copy('all')),exportButton=control('导出 Excel',exportExcel);
      const nativeItem=element('div','el-form-item dplus-native-item'),nativeContent=element('div','el-form-item__content');nativeContent.append(native,primary);nativeItem.append(nativeContent);
      const originalItem=form.querySelector('button.exec')?.closest('.el-form-item');originalItem?.before(nativeItem);
      for(const b of form.querySelectorAll('button'))if(b!==primary&&b!==native&&(b.matches('.exec')||['中断查询','sql格式化','执行计划'].includes(b.textContent?.trim()||'')))b.closest('.el-form-item')?.classList.add('dplus-native-hidden');
      const resultSql=element('span','dplus-result-sql');resultSql.setAttribute('aria-label','当前结果 SQL');
      bar.append(control('设置',listaggDialog),date,state,resultSql,copyData,copyAll,exportButton);
      form.append(bar);toolbarMap.set(form,{bar,nativeItem,state,resultSql,primary,native,date,copy:[copyData,copyAll,exportButton]});
      const input=form.querySelector<HTMLInputElement>('input');if(input){input.setAttribute('aria-label','查询条数');input.inputMode='numeric';}
    }
    for(const [form,value] of toolbarMap)if(!form.isConnected){value.bar.remove();value.nativeItem.remove();toolbarMap.delete(form);}
    updateBars();
  }
  const originalPost=win.axios.post;
  const interceptedPost=function(this:unknown,url:string,data:Legacy,config?:unknown){
    if(typeof url==='string'&&/(?:^|\/)dataquery\/queryabort(?:\?|$)/.test(url)){
      const target=app.tabData.find((t:Legacy)=>t.reqKey===data?.reqKey);
      if(target){resultTabs.invalidate(target);resultCache.delete(target.name);updateBars();}
      return originalPost.call(this,url,data,config);
    }
    if(typeof url==='string'&&/(?:^|\/)dataquery\/saveComment(?:\?|$)/.test(url)){
      return originalPost.call(this,url,data,config).then((response:NativeResponse)=>{if((response.data as Legacy)?.success)void loadServer();return response;});
    }
    if(typeof url!=='string'||!/(?:^|\/)dataquery\/runsqls(?:\?|$)/.test(url)||!data?.runSql)return originalPost.call(this,url,data,config);
    const mode=nextMode;nextMode='normal';
    const tab=app.tabData.find((t:Legacy)=>String(t.reqKey)===String(data.reqKey))||active();
    const name=tab?.name||app.tabActiveIndex,source=String(data.runSql),started=Date.now();
    const resultRun=resultTabs.begin(tab,data.reqKey);
    const historyEntry:SqlEntry={id:uid(),title:String(tab?.title||'SQL 查询'),sql:source,context:{...context(),dsName:String(data.dsName),dsSchema:String(data.dsSchema)},date:selectedDate,time:started,mode};
    const run={mode,cancelled:false,reqKey:data.reqKey};runningQueries.set(name,run);
    resultCache.delete(name);status('正在查询…',false,name);
    const process=async()=>{
      try{
        if(authExpired)throw new AuthenticationError('DACP 登录已失效，请重新登录后刷新页面');
        if(!data.dsName||!data.dsSchema)throw new Error('请先选择数据源和模式名');
        const cap=queryLimit(data.limit,mode),options={...listaggOptions,limit:cap};
        const result=await executeOnMarket({sql:source,date:selectedDate,mode,limit:cap,listagg:options},historyEntry.context,async(runSql,limit,route)=>{
          if(run.cancelled)throw new Error('查询已中断');
          const response=await originalPost.call(win.axios,url,{...data,dsName:route.dsName,env:route.env,runSql,limit},config) as NativeResponse;
          if(run.cancelled)throw new Error('查询已中断');
          return response;
        },async()=>{
          if(run.cancelled||!resultTabs.current(tab,resultRun))throw new Error('查询已中断');
          const response=await win.axios.get('/dacp/dataps/user/member',{timeout:12000});
          if(run.cancelled||!resultTabs.current(tab,resultRun))throw new Error('查询已中断');
          return response;
        });
        if(run.cancelled||!resultTabs.current(tab,resultRun))throw new Error('查询已中断');
        const view=resultTabs.present(result.response,tab,resultRun,result.expanded);
        resultCache.set(name,{tables:result.tables,results:view.results||[],sql:result.expanded,mode,limit:cap});
        const rowCount=result.tables.reduce((n,t)=>n+(t?.rows.length||0),0);
        void rpc('history',{...historyEntry,context:result.route,rows:rowCount}).catch(()=>status('查询完成，但执行历史保存失败',true,name));
        const routeText=result.switched?`${result.route.dsName}（${result.route.env==='prod'?'生产':'开发'}） · `:'';
        status(`${routeText}${rowCount.toLocaleString()} 行 · ${((Date.now()-started)/1000).toFixed(2)} 秒${rowCount===cap?' · 已达行数上限':''}`,false,name);
        return view.response;
      }catch(e){
        if(run.cancelled||!resultTabs.current(tab,resultRun)){
          // Native code only discards stale responses when reqKey is non-null.
          // A newer completed query clears it, so keep this late response stale too.
          if(tab&&!tab.reqKey){
            const staleKey='cancelled-'+String(run.reqKey);tab.reqKey=staleKey;
            setTimeout(()=>{if(tab.reqKey===staleKey)tab.reqKey=null;},0);
          }
          return {data:{success:false,msg:'查询已中断',results:[]}};
        }
        if(e instanceof AuthenticationError)authExpired=true;
        const message=(e instanceof Error?e.message:'查询失败').replace(/JSESSIONID\s*[=:]\s*[^\s;]+/gi,'JSESSIONID=[已隐藏]');
        void rpc('history',{...historyEntry,error:message}).catch(()=>{});
        const view=resultTabs.present({data:{success:false,msg:message,results:[]}},tab,resultRun,source);
        resultCache.set(name,{tables:[],results:view.results||[],sql:source,mode,limit:20});
        status('',false,name);
        return view.response;
      }finally{if(runningQueries.get(name)===run)runningQueries.delete(name);}
    };return process();
  };
  win.axios.post=interceptedPost;
  cleanups.push(()=>{if(win.axios.post===interceptedPost)win.axios.post=originalPost;});
  if(local.workspace&&app.tabData.every((t:Legacy)=>!String(t.runSql||'').trim()))await restore(local.workspace);
  const ai=mountAiEditor(rpc,{active,editor:cm,tabs:()=>app.tabData,set:(tab,session)=>app.$set(tab,'dplusAi',session),save:scheduleCache,status,update:updateBars,
    prepare:async(signal)=>{
      const ctx={...context()};if(!ctx.dsName||!ctx.dsSchema)throw new Error('请先选择数据源和模式名');
      const state=await rpc<LocalState>('load');signal.throwIfAborted();
      let saved:SqlEntry[]|undefined;
      const getSaved=async()=>{
        if(!saved){saved=await fetchSaved();signal.throwIfAborted();serverEntries=saved;renderList();}
        return saved;
      };
      return {context:{...ctx,date:selectedDate||defaultDate(),historyScope:'当前用户/团队的本地最近 500 条执行记录'},
        execute:async(call:ToolCall)=>{
          signal.throwIfAborted();
          const entries=['search_saved_sql','list_skills','load_skill'].includes(call.function.name)||(call.function.name==='read_sql'&&JSON.parse(call.function.arguments).source==='saved')?await getSaved():[];
          return executeAiTool(call,{history:state.history,saved:entries,context:ctx,signal,columns:async source=>{
            if(authExpired)throw new AuthenticationError('登录已失效，请重新登录');
            const result=await executeOnMarket({sql:source,date:selectedDate,mode:'listagg',limit:10000,listagg:{...listaggOptions,limit:10000}},ctx,async(runSql,limit,route)=>{
              signal.throwIfAborted();
              try{return await originalPost.call(win.axios,'/dacp/dataquery/runsqls',{...route,runSql,limit,reqKey:Date.now(),dimcode:win.dimcode,isExplain:false,hasRemote:win.hasRemote},{signal,timeout:55000});}
              catch(e){signal.throwIfAborted();throw e;}
            },()=>win.axios.get('/dacp/dataps/user/member',{signal,timeout:12000}));
            signal.throwIfAborted();return result.tables[0]!;
          }}).catch(e=>{if(e instanceof AuthenticationError)authExpired=true;throw e;});
        },
      };
    },
  });
  cleanups.push(ai.dispose);
  const originalRemove=app.removeTab;
  app.removeTab=function(name:string){if(app.tabObj[name])ai.close(app.tabObj[name]);return originalRemove.call(app,name);};
  cleanups.push(()=>{app.removeTab=originalRemove;});
  const shell=mountShell(name=>{if(app.tabObj[name])app.tabActiveIndex=name;},name=>app.removeTab(name),(name,title)=>{const tab=app.tabObj[name];if(tab){app.$set(tab,'title',title);scheduleCache();}},()=>{app.addQuery();app.$nextTick(()=>cm()?.focus());});
  const syncShell=()=>shell.update(app.tabData,app.tabActiveIndex);
  syncShell();cleanups.push(shell.dispose);
  cleanups.push(app.$watch(()=>app.tabData.map((t:Legacy)=>[t.name,t.title]),syncShell,{deep:true}));
  cleanups.push(app.$watch(()=>app.tabActiveIndex,syncShell));
  const frame=document.querySelector<HTMLElement>('.elx-tab-frame'),db=document.querySelector<HTMLElement>('.db-content');
  let observedNav:HTMLElement|null=null;
  function positionAddButton(){
    const nav=document.querySelector<HTMLElement>('.edit-tabs > .el-tabs__header .el-tabs__nav'),scroll=document.querySelector<HTMLElement>('.edit-tabs > .el-tabs__header .el-tabs__nav-scroll');
    if(!frame||!nav||!scroll||disposed)return;
    if(nav!==observedNav){if(observedNav)tabResize.unobserve(observedNav);navScroll.disconnect();navScroll.observe(nav,{attributes:true,attributeFilter:['style']});tabResize.observe(nav);observedNav=nav;}
    const dbWidth=`${Math.ceil(db?.getBoundingClientRect().width||360)+20}px`;
    if(frame.style.getPropertyValue('--dp-db-width')!==dbWidth)frame.style.setProperty('--dp-db-width',dbWidth);
    const f=frame.getBoundingClientRect(),n=nav.getBoundingClientRect(),s=scroll.getBoundingClientRect();
    const left=Math.max(s.left,Math.min(n.right,s.right))+4-f.left,top=n.top-f.top;
    for(const [key,value] of [['--dp-add-left',`${left}px`],['--dp-add-top',`${top}px`]])if(frame.style.getPropertyValue(key!)!==value)frame.style.setProperty(key!,value!);
  }
  const tabResize=new ResizeObserver(positionAddButton);for(const node of [frame,db])if(node)tabResize.observe(node);
  const navScroll=new MutationObserver(positionAddButton);
  document.querySelector('.add-query')?.setAttribute('aria-label','新增 SQL 页签');positionAddButton();
  cleanups.push(()=>{tabResize.disconnect();navScroll.disconnect();frame?.style.removeProperty('--dp-add-left');frame?.style.removeProperty('--dp-add-top');frame?.style.removeProperty('--dp-db-width');});
  ready=true;
  cleanups.push(app.$watch(()=>app.tabData.map((t:Legacy)=>[t.name,t.title,t.runSql,t.limit]),()=>{mountBars();scheduleCache();app.$nextTick(positionAddButton);},{deep:true}));
  cleanups.push(app.$watch(()=>app.tabActiveIndex,()=>{mountBars();updateBars();void cache();}));
  cleanups.push(app.$watch(()=>active()?.execShow,updateBars));
  cleanups.push(app.$watch(()=>active()?.tableActiveName,updateBars));
  cleanups.push(app.$watch(()=>JSON.stringify(context()),()=>void cache()));
  let mountTimer:ReturnType<typeof setTimeout>|undefined;
  const observer=new MutationObserver(records=>{
    // Ignore our own labels and native editor/result cell updates. Only pane/form
    // structure can require reattaching the toolbar after a Vue patch.
    const structural=records.some(r=>[...r.addedNodes,...r.removedNodes].some(n=>n instanceof Element&&(n.matches('.toolbar,form,.dplus-bar')||n.querySelector('.toolbar,form,.dplus-bar'))));
    if(structural&&mountTimer===undefined)mountTimer=setTimeout(()=>{mountTimer=undefined;mountBars();},0);
  });
  const editTabs=document.querySelector('.edit-tabs');if(editTabs)observer.observe(editTabs,{childList:true,subtree:true});
  cleanups.push(()=>{observer.disconnect();clearTimeout(mountTimer);});
  const onHide=()=>void cache();window.addEventListener('pagehide',onHide);document.addEventListener('visibilitychange',onHide);
  cleanups.push(()=>{window.removeEventListener('pagehide',onHide);document.removeEventListener('visibilitychange',onHide);});
  mountBars();renderList();window.dispatchEvent(new Event('resize'));app.resize();await cache();void loadServer();
  win.__DACP_PLUS__={version:'0.1.4',snapshot,result:currentTable,dispose:()=>{
    disposed=true;cleanups.forEach(f=>f());window.removeEventListener('message',receive);pending.forEach(p=>{clearTimeout(p.timer);p.reject(new Error('扩展已卸载'));});pending.clear();
    for(const [form,v] of toolbarMap){v.bar.remove();v.nativeItem.remove();form.classList.remove('dplus-actions-host');form.querySelectorAll('.dplus-native-hidden').forEach(e=>e.classList.remove('dplus-native-hidden'));}sidebar.remove();reopen.remove();document.documentElement.classList.remove('dplus-on','dplus-collapsed');delete win.__DACP_PLUS__;window.dispatchEvent(new Event('resize'));
  }};
}

