import {browser} from 'wxt/browser';
import {emptyState,loadState,saveEntry,saveWorkspace,type StoredState} from '../src/storage';
import {setupAiBackground} from '../src/ai-background';
import {normalizeSavePrefix} from '../src/save-prefix';
import {setupPageInjection} from '../src/page-injection';
import {setupCookieKeep} from '../src/cookie-keep';

export default defineBackground(()=>{
  setupAiBackground();
  setupPageInjection();
  setupCookieKeep(browser.cookies);
  let queue=Promise.resolve<unknown>(undefined);
  browser.runtime.onMessage.addListener((message,sender,sendResponse)=>{
    if(!message||message.channel!=='dacp-plus-storage-v1')return;
    if(!sender.tab||!sender.url||new URL(sender.url).origin!=='http://135.10.141.31:9000'){sendResponse({error:'不支持的页面'});return;}
    const job=queue.then(async()=>{
      try{
        const {scope,action,data}=message;
        if(typeof scope!=='string'||scope.length>500)throw new Error('缓存作用域无效');
        const key=`dacp-plus/v1/${scope}`,tabId=String(sender.tab!.id);
        const stored=await browser.storage.local.get(key);const state=(stored[key] as StoredState|undefined)||emptyState();
        if(state.version!==1)throw new Error('缓存版本不兼容，请先导出已有 SQL');
        if(action==='load')return {data:loadState(state,tabId)};
        if(action==='cache')saveWorkspace(state,tabId,data);
        else if(action==='history')saveEntry(state,data,'history');
        else if(action==='save')saveEntry(state,data,'saved');
        else if(action==='removeSaved')state.saved=state.saved.filter(e=>e.id!==data.id);
        else if(action==='savePrefix'){
          if(typeof data?.prefix!=='string'||data.prefix.length>200)throw new Error('保存前缀不能超过 200 个字符');
          state.savePrefix=normalizeSavePrefix(data.prefix);
        }
        else throw new Error('未知操作');
        await browser.storage.local.set({[key]:state});return {data:action==='cache'?true:loadState(state,tabId)};
      }catch(e){return {error:e instanceof Error?e.message:'本机保存失败'};}
    });
    queue=job.catch(()=>{});
    // Older Chromium requires sendResponse + true for asynchronous replies.
    void job.then(sendResponse);
    return true;
  });
});
