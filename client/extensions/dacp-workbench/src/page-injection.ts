import {browser} from 'wxt/browser';

const CHANNEL='dacp-plus-inject-v1';

export async function injectPage(){
  const reply=await browser.runtime.sendMessage({channel:CHANNEL});
  if(!reply?.ok)throw new Error(reply?.error||'页面增强加载失败，请重新加载扩展后刷新页面');
}

export function setupPageInjection(){
  browser.runtime.onMessage.addListener((message,sender,sendResponse)=>{
    if(message?.channel!==CHANNEL)return;
    let file:'/shell-page.js'|'/page.js'|undefined;
    try{
      const url=new URL(sender.url||'');
      if(url.origin==='http://135.10.141.31:9000'){
        if(url.pathname==='/dacp/console/frame')file='/shell-page.js';
        else if(url.pathname.startsWith('/dacp/dataquery/data_query'))file='/page.js';
      }
    }catch{/* Reject requests without a valid page URL. */}
    if(!file||sender.tab?.id===undefined){sendResponse({error:'不支持的页面'});return;}
    // Target the requesting document so a late reply cannot inject into its replacement after a refresh.
    const target={tabId:sender.tab.id,...(sender.documentId?{documentIds:[sender.documentId]}:{frameIds:[sender.frameId??0]})};
    void browser.scripting.executeScript({target,world:'MAIN',files:[file]}).then(
      ()=>sendResponse({ok:true}),
      error=>sendResponse({error:error instanceof Error?error.message:'页面增强加载失败'}),
    );
    // Keep callback replies compatible with older Chromium browsers.
    return true;
  });
}
