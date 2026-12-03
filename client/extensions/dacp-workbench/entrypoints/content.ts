import {browser} from 'wxt/browser';
import {injectPage} from '../src/page-injection';
import {buildXlsx,copyTable,copyText,downloadBlob} from '../src/export';
import {buildSqlZip} from '../src/sql-archive';

export default defineContentScript({
  matches:['http://135.10.141.31/dacp/dataquery/data_query*'],
  allFrames:true,
  runAt:'document_idle',
  async main(ctx){
    if(location.origin!=='http://135.10.141.31:9000')return;
    const aiPorts=new Map<string,ReturnType<typeof browser.runtime.connect>>();
    const toolRequests=new Map<string,Set<string>>();
    let aiGesture=0;
    ctx.addEventListener(document,'keydown',e=>{if(e.isTrusted&&e.altKey&&e.key==='Enter')aiGesture=Date.now();},{capture:true});
    ctx.onInvalidated(()=>{for(const port of aiPorts.values())port.disconnect();aiPorts.clear();});
    const onMessage=async(event:MessageEvent)=>{
      if(event.source!==window||event.origin!==location.origin||event.data?.channel!=='dacp-plus-request-v1')return;
      const {id,action,data,scope}=event.data;if(typeof id!=='string')return;
      try{
        let result:unknown;
        if(action==='aiSettings'){result=browser.runtime.getURL('/options.html')+'?embed=1';}
        else if(action==='aiCancel'){aiPorts.get(data.id)?.postMessage({type:'cancel'});result=true;}
        else if(action==='aiToolResult'){
          if(!toolRequests.get(data.id)?.delete(data.requestId))throw new Error('工具请求已结束');
          aiPorts.get(data.id)?.postMessage({type:'tool_result',requestId:data.requestId,result:data.result,error:data.error});result=true;
        }
        else if(action==='aiStart'){
          if(Date.now()-aiGesture>1500)throw new Error('请在编辑器按 Alt+Enter 发送');aiGesture=0;
          const port=browser.runtime.connect({name:'dacp-ai'});aiPorts.set(data.id,port);toolRequests.set(data.id,new Set());let ended=false;
          const emit=(event:unknown)=>window.postMessage({channel:'dacp-plus-ai-event-v1',id:data.id,event},location.origin);
          port.onMessage.addListener(event=>{if(event.type==='done'||event.type==='error')ended=true;if(event.type==='tool_execute')toolRequests.get(data.id)?.add(event.requestId);if(event.type!=='ping')emit(event);});
          port.onDisconnect.addListener(()=>{aiPorts.delete(data.id);toolRequests.delete(data.id);if(!ended)emit({type:'error',message:'AI 连接已断开，输入已保留'});});
          port.postMessage({type:'start',messages:data.messages,context:data.context});result=true;
        }
        else if(action==='copy'){copyTable(data.table,data.headers,data.onlyHeaders);result=true;}
        else if(action==='copyText'){if(typeof data.text!=='string')throw new Error('复制内容无效');copyText(data.text);result=true;}
        else if(action==='xlsx'){
          const buffer=await buildXlsx(data.table);
          downloadBlob(buffer as BlobPart,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',data.name+'.xlsx');result=true;
        }else if(action==='exportSqlZip'){
          if(!Array.isArray(data.entries)||data.entries.length>500000)throw new Error('SQL 清单无效');
          const buffer=await buildSqlZip(data.entries);downloadBlob(buffer as BlobPart,'application/zip','已保存SQL_'+new Date().toISOString().slice(0,10)+'.zip');result=true;
        }else if(action==='exportSql'){
          if(typeof data.sql!=='string'||data.sql.length>2000000)throw new Error('SQL 文件内容无效');
          downloadBlob(data.sql,'text/plain;charset=utf-8',data.name+'.sql');result=true;
        }else if(['load','cache','history','save','removeSaved','savePrefix'].includes(action)){
          const reply=await browser.runtime.sendMessage({channel:'dacp-plus-storage-v1',action,data,scope});
          if(reply.error)throw new Error(reply.error);result=reply.data;
        }else return;
        window.postMessage({channel:'dacp-plus-response-v1',id,data:result},location.origin);
      }catch(e){window.postMessage({channel:'dacp-plus-response-v1',id,error:e instanceof Error?e.message:'操作失败'},location.origin);}
    };
    ctx.addEventListener(window,'message',onMessage);
    await injectPage();
  },
});
