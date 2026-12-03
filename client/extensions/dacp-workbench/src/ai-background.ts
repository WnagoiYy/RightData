import {browser} from 'wxt/browser';
import {aiDefaults,aiRequestId,endpoint,streamChat,upgradeAiSettings,validateMessages} from './ai';
import {loadAiSettings} from './ai-settings-store';
export function setupAiBackground(){
  browser.runtime.onMessage.addListener((message,sender,sendResponse)=>{
    if(message?.channel==='dacp-plus-ai-options'&&sender.url&&new URL(sender.url).origin==='http://135.10.141.31:9000'){
      void browser.runtime.openOptionsPage().then(()=>sendResponse(true),()=>sendResponse(false));
      return true;
    }
  });
  browser.runtime.onConnect.addListener(port=>{
    if(port.name!=='dacp-ai'||!port.sender?.url||new URL(port.sender.url).origin!=='http://135.10.141.31:9000')return;
    const controller=new AbortController();let started=false;
    const pending=new Map<string,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
    controller.signal.addEventListener('abort',()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('生成已停止'));}pending.clear();},{once:true});
    port.onDisconnect.addListener(()=>controller.abort());
    const send=(data:unknown)=>{try{port.postMessage(data);}catch{controller.abort();}};
    port.onMessage.addListener(message=>{
      if(message.type==='tool_result'){
        const p=pending.get(message.requestId);if(!p)return;pending.delete(message.requestId);clearTimeout(p.timer);
        if(message.error)p.reject(new Error(String(message.error).slice(0,1000)));else p.resolve(message.result);return;
      }
      if(message.type==='cancel'){controller.abort();return;}if(message.type!=='start'||started)return;started=true;
      void(async()=>{
        const timeout=setTimeout(()=>controller.abort(),300000);
        const keepAlive=setInterval(()=>send({type:'ping'}),15000);
        try{
          const saved=await loadAiSettings()||aiDefaults(),settings=upgradeAiSettings(saved);
          const origin=new URL(endpoint(settings.profiles[settings.provider].baseUrl)).origin+'/*';
          if(!await browser.permissions.contains({origins:[origin]}))throw new Error('请在 AI 设置中保存配置并允许访问 API 地址');
          const context=message.context;
          if(!context||JSON.stringify(context).length>4000)throw new Error('查询上下文无效');
          const sql=await streamChat(settings,validateMessages(message.messages),controller.signal,delta=>send({type:'delta',...delta}),fetch,{
            context,event:send,execute:call=>new Promise((resolve,reject)=>{
              controller.signal.throwIfAborted();const requestId=aiRequestId();
              const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('工具执行超时'));},60000);
              pending.set(requestId,{resolve,reject,timer});send({type:'tool_execute',requestId,call});
            }),
          });
          send({type:'done',sql});
        }catch(e){send({type:'error',message:controller.signal.aborted?'生成已停止':e instanceof Error?e.message:'AI 请求失败'});}
        finally{clearTimeout(timeout);clearInterval(keepAlive);controller.abort();port.disconnect();}
      })();
    });
  });
}
