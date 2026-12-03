import {aiRequestId,promptComment,type AiSession} from './ai';
import {toolLabels,type ToolCall} from './ai-tools';
import type {Rpc} from './types';
type Legacy=Record<string,any>;
interface Adapter {active:()=>Legacy|undefined;editor:(name?:string)=>Legacy|undefined;tabs:()=>Legacy[];set:(tab:Legacy,session:AiSession)=>void;save:()=>void;status:(text:string,error:boolean,name:string)=>void;update:()=>void;prepare:(signal:AbortSignal)=>Promise<{context:unknown;execute:(call:ToolCall)=>Promise<unknown>}>}
export function mountAiEditor(rpc:Rpc,a:Adapter){
  const runs=new Map<string,{tab:Legacy;editor:Legacy;widget:Legacy;node:HTMLElement;before:string;from:number;to:number;prompt:string;reasoning:string;content:string;oldReadOnly:unknown;controller:AbortController;execute?:(call:ToolCall)=>Promise<unknown>}>();
  const completed=new Map<Legacy,Legacy>();
  const byTab=(tab:Legacy)=>[...runs].find(([,run])=>run.tab===tab);
  function finish(id:string,sql?:string,error?:string){
    const run=runs.get(id);if(!run)return;runs.delete(id);run.controller.abort();run.widget.clear();run.editor.setOption('readOnly',run.oldReadOnly);
    if(a.tabs().includes(run.tab)){
      if(sql&&run.editor.getValue()===run.before){
        const document=run.before.slice(0,run.from)+promptComment(run.prompt)+'\n'+sql+'\n\n'+run.before.slice(run.to);
        run.editor.replaceRange(promptComment(run.prompt)+'\n'+sql+'\n\n',run.editor.posFromIndex(run.from),run.editor.posFromIndex(run.to),'ai-result');
        const session:AiSession=run.tab.dplusAi||{messages:[],lastDocument:''};
        a.set(run.tab,{messages:[...session.messages,{role:'user',content:run.prompt},{role:'assistant',content:sql,reasoning_content:run.reasoning}],lastDocument:document});
        a.status('SQL 已生成',false,run.tab.name);a.save();
      }else a.status(error||'编辑内容已改变，未覆盖原文',true,run.tab.name);
    }
    if(a.tabs().includes(run.tab)){
      const count=run.node.querySelectorAll('[data-call-id]').length;
      run.node.querySelector('span')!.textContent=sql?'生成完成'+(count?' · '+count+' 次工具调用':''):'已停止 · '+(error||'未覆盖原文');
      for(const details of run.node.querySelectorAll('details'))details.open=false;
      (run.node as HTMLDetailsElement).open=false;
      const close=run.node.querySelector('button')!;close.textContent='关闭';
      const widget=run.editor.addLineWidget(run.editor.posFromIndex(Math.min(run.from,run.editor.getValue().length)).line,run.node,{coverGutter:false,noHScroll:true});
      close.onclick=()=>{widget.clear();completed.delete(run.tab);};completed.set(run.tab,widget);
    }
    a.update();
  }
  async function send(){
    const tab=a.active(),editor=a.editor();if(!tab||!editor)return;
    const existing=byTab(tab);if(existing){existing[1].controller.abort();await rpc('aiCancel',{id:existing[0]});return;}
    if(tab.execShow===false){a.status('请等待当前查询结束',true,tab.name);return;}
    const before=String(editor.getValue()),session:AiSession=tab.dplusAi||{messages:[],lastDocument:''};
    let from=0,to=before.length;
    if(editor.somethingSelected()){from=editor.indexFromPos(editor.getCursor('from'));to=editor.indexFromPos(editor.getCursor('to'));}
    else if(session.lastDocument&&before.startsWith(session.lastDocument))from=session.lastDocument.length;
    const prompt=before.slice(from,to).trim();
    if(!prompt){a.status('请在编辑器末尾输入需求，或选中文本后按 Alt+Enter',true,tab.name);return;}
    completed.get(tab)?.clear();completed.delete(tab);
    const id=aiRequestId(),node=document.createElement('details'),head=document.createElement('summary'),label=document.createElement('span'),stop=document.createElement('button');
    node.className='dplus-ai-progress';node.open=true;label.textContent='正在准备…';label.setAttribute('aria-live','polite');stop.type='button';stop.textContent='停止';stop.onclick=e=>{e.preventDefault();runs.get(id)?.controller.abort();void rpc('aiCancel',{id});};head.append(label,stop);node.append(head);
    const widget=editor.addLineWidget(editor.posFromIndex(to).line,node,{coverGutter:false,noHScroll:true});
    node.addEventListener('toggle',()=>{const current=runs.get(id);if(current)current.widget.changed();else completed.get(tab)?.changed();});
    const run={tab,editor,widget,node,before,from,to,prompt,reasoning:'',content:'',oldReadOnly:editor.getOption('readOnly'),controller:new AbortController(),execute:undefined as undefined|((call:ToolCall)=>Promise<unknown>)};runs.set(id,run);editor.setOption('readOnly',true);a.update();a.status('AI 正在生成…',false,tab.name);
    try{const prepared=await a.prepare(run.controller.signal);run.controller.signal.throwIfAborted();run.execute=prepared.execute;await rpc('aiStart',{id,messages:[...session.messages,{role:'user',content:prompt}],context:prepared.context});}catch(e){finish(id,undefined,run.controller.signal.aborted?'生成已停止':e instanceof Error?e.message:'发送失败');}
  }
  const receive=(event:MessageEvent)=>{
    if(event.source!==window||event.origin!==location.origin||event.data?.channel!=='dacp-plus-ai-event-v1')return;
    const {id,event:data}=event.data,run=runs.get(id);if(!run)return;
    const detail=(title:string)=>{const d=document.createElement('details'),s=document.createElement('summary'),p=document.createElement('pre');s.textContent=title;d.append(s,p);run.node.append(d);d.addEventListener('toggle',()=>run.widget.changed());return d;};
    if(data.type==='tool_execute'){
      void(async()=>{try{run.controller.signal.throwIfAborted();if(!run.execute)throw new Error('工具未就绪');const result=await run.execute(data.call);run.controller.signal.throwIfAborted();await rpc('aiToolResult',{id,requestId:data.requestId,result});}catch(e){if(!run.controller.signal.aborted)await rpc('aiToolResult',{id,requestId:data.requestId,error:e instanceof Error?e.message:'工具执行失败'}).catch(()=>{});}})();return;
    }
    if(data.type==='round'){
      run.reasoning='';run.content='';detail('第 '+data.round+' 轮思考').className='dplus-ai-thought';run.widget.changed();return;
    }
    if(data.type==='tool_start'){
      const name=toolLabels[data.call.function.name]||'工具调用',d=detail(name+' · 进行中');d.dataset.callId=data.call.id;d.querySelector('pre')!.textContent=data.call.function.arguments;
      run.node.querySelector('span')!.textContent=name+'…';run.widget.changed();return;
    }
    if(data.type==='tool_end'){
      const d=[...run.node.querySelectorAll('details')].reverse().find(d=>d.dataset.callId===data.id);if(d){const r=data.result;d.querySelector('summary')!.textContent=(toolLabels[data.name]||'工具调用')+' · '+(r?.error?'失败':typeof r?.total==='number'?r.total+' 条':'完成');d.querySelector('pre')!.textContent+='\n'+JSON.stringify(r,null,2).slice(0,10000)+(JSON.stringify(r).length>10000?'\n（面板仅显示前 10000 字符）':'');}run.widget.changed();return;
    }
    if(data.type==='done'){finish(id,data.sql);return;}if(data.type==='error'){finish(id,undefined,data.message);return;}
    if(data.type==='delta'){
      run.content+=data.content||'';run.reasoning+=data.reasoning||'';
      run.node.querySelector('span')!.textContent=run.content?'正在生成 SQL…':'正在思考…';
      const thoughts=run.node.querySelectorAll('.dplus-ai-thought');const d=thoughts[thoughts.length-1]||detail('思考与生成');
      const pre=d.querySelector('pre')!;pre.textContent=(run.reasoning+(run.content?'\n\n'+run.content:'')).slice(-12000);run.widget.changed();pre.scrollTop=pre.scrollHeight;
    }
  };
  const key=(event:KeyboardEvent)=>{
    if(!event.isTrusted||!event.altKey||event.key!=='Enter'||!(event.target instanceof Element)||!event.target.closest('.CodeMirror'))return;
    event.preventDefault();event.stopImmediatePropagation();if(event.repeat)return;
    void send().catch(e=>{const tab=a.active();if(tab)a.status(e instanceof Error?e.message:'发送失败',true,tab.name);});
  };
  document.addEventListener('keydown',key,true);window.addEventListener('message',receive);
  return {busy:(tab:Legacy|undefined)=>!!tab&&!!byTab(tab),close(tab:Legacy){const run=byTab(tab);if(run){void rpc('aiCancel',{id:run[0]});finish(run[0],undefined,'生成已停止');}completed.get(tab)?.clear();completed.delete(tab);},dispose(){for(const [id] of runs){void rpc('aiCancel',{id});finish(id,undefined,'生成已停止');}for(const widget of completed.values())widget.clear();completed.clear();document.removeEventListener('keydown',key,true);window.removeEventListener('message',receive);}};
}
