// Adapt statement results to DACP's existing result tabs and table component.
type Legacy=Record<string,any>;
export interface StatementResult {success:boolean;titles?:string[];datas?:unknown[];msg?:string;runSql?:string;[key:string]:unknown}
export interface ResultRun {reqKey:unknown;current:boolean}
const uid=()=>Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join('');
export const hasResultTable=(r:StatementResult|undefined)=>!!r?.success&&Array.isArray(r.titles)&&r.titles.length>0&&Array.isArray(r.datas);

export function mountResultTabs(app:Legacy,Vue:Legacy|undefined,updated:()=>void){
  let disposed=false;
  const runs=new WeakMap<object,ResultRun>(),timers=new Set<ReturnType<typeof setTimeout>>();
  const options=Vue?.options?.components?.['table-editor']?.options;
  const originalVisible=app.handleResultShow;
  const resultVisible=(time:unknown)=>!String(time||'').includes('正在');
  // Native DACP also hides completed results whose elapsed text contains "0 秒".
  // An all-error batch has that elapsed value, but must still show its log tabs.
  if(typeof originalVisible==='function')app.handleResultShow=resultVisible;
  function beforeCreate(this:Legacy){
    if(!this.$options.propsData?.result?.dplusResultLog)return;
    // A log is rendered in the native tab without mounting a Handsontable or
    // creating an IndexedDB table. These options belong to this instance only.
    Object.assign(this.$options,{
      data:()=>({}),methods:{resize(){}},watch:{},
      created:[],beforeMount:[],mounted:[],beforeDestroy:[],destroyed:[],
      render(this:Legacy,h:Function){
        const log=this.result.dplusResultLog;
        return h('pre',{class:['dplus-result-log',{'is-error':log.error}],attrs:{role:'log',tabindex:'0'}},[log.message]);
      },
    });
  }
  if(options)options.beforeCreate=[...(options.beforeCreate||[]),beforeCreate];
  function invalidate(tab:Legacy){
    const run=runs.get(tab);if(run)run.current=false;runs.delete(tab);
  }
  function begin(tab:Legacy,reqKey:unknown){
    invalidate(tab);const run={reqKey,current:true};runs.set(tab,run);return run;
  }
  const current=(tab:Legacy,run:ResultRun)=>!disposed&&run.current&&runs.get(tab)===run&&app.tabData.includes(tab);
  function logResult(result:StatementResult,missingTable=false){
    const id=String(result.id||uid());result.id=id;
    const message=missingTable?'结果表格加载失败':typeof result.msg==='string'&&result.msg.trim()?result.msg:result.success?'执行成功':'SQL 执行失败';
    return {id,data:[],columns:[],loadData:false,filter:{pageNum:1,pageSize:50,total:0},rowVisible:false,colVisible:false,
      row:{id:uid(),data:[],columns:[],loadData:false,filter:{pageNum:1,pageSize:50,total:0}},
      dplusResultLog:{message,error:missingTable||!result.success}};
  }
  function present<T extends {data:unknown}>(response:T,tab:Legacy,run:ResultRun,sql:string){
    const body=response.data as Legacy|null;
    if(!body||typeof body!=='object')return {response,results:undefined};
    if(typeof body.success!=='boolean'&&!Array.isArray(body.results))return {response,results:undefined};
    const results:StatementResult[]=Array.isArray(body.results)&&body.results.length?body.results:
      [{success:body.success===true,msg:String(body.msg||(body.success?'执行成功':'SQL 执行失败')),runSql:sql}];
    if(!current(tab,run))return {response:{...response,data:{success:false,results:[]}},results:undefined};
    const timer=setTimeout(()=>{
      timers.delete(timer);
      if(!current(tab,run)||(tab.reqKey!=null&&tab.reqKey!==run.reqKey))return;
      const tables=new Map<string,Legacy>(tab.results.map((r:Legacy)=>[String(r.id),r]));
      tab.results=results.map(result=>{
        if(hasResultTable(result)){const table=tables.get(String(result.id));if(table)return table;}
        return logResult(result,hasResultTable(result));
      });
      tab.tableActiveName=tab.results[0]?.id||'';
      tab.execSuccess=true;tab.activeTabIndex='result';
      app.$nextTick(updated);
    },0);
    timers.add(timer);
    // Only table results enter DACP's table-creation path. The original failure
    // records remain in the result model and become log tabs after that path.
    const tables=results.filter(hasResultTable);
    const nativeResponse=body.success===true&&tables.length===results.length?response:{...response,data:{...body,success:true,results:tables}};
    return {response:nativeResponse,results};
  }
  return {begin,invalidate,current,present,dispose(){
    disposed=true;for(const timer of timers)clearTimeout(timer);timers.clear();
    if(options)options.beforeCreate=(options.beforeCreate||[]).filter((hook:Function)=>hook!==beforeCreate);
    if(app.handleResultShow===resultVisible)app.handleResultShow=originalVisible;
  }};
}
