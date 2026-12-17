import type {browser} from 'wxt/browser';

const host='135.10.141.31';
const session={url:`http://${host}:9000/dacp`,name:'JSESSIONID'};
const lifetime=30*24*60*60;

export function setupCookieKeep(cookies:typeof browser.cookies){
  if(!cookies)return;
  let pending=Promise.resolve();
  function refresh(storeId?:string){
    // Re-read after a rotation or logout. Never replay an old event's value.
    pending=pending.then(async()=>{
      const cookie=await cookies.get({...session,storeId});
      if(!cookie?.session||!cookie.value||cookie.path!=='/dacp'||cookie.secure||
        cookie.domain.replace(/^\./,'')!==host||cookie.partitionKey)return;
      const {value,path,httpOnly,secure,sameSite}=cookie;
      const saved=await cookies.set({...session,value,path,httpOnly,secure,sameSite,
        storeId:cookie.storeId,expirationDate:Math.floor(Date.now()/1000)+lifetime});
      if(!saved)throw new Error();
    }).catch(()=>{console.warn('DACP 登录状态未能保留');});
    return pending;
  }
  cookies.onChanged.addListener(({removed,cookie})=>{
    if(!removed&&cookie.session&&cookie.name===session.name&&cookie.path==='/dacp'&&
      cookie.domain.replace(/^\./,'')===host)void refresh(cookie.storeId);
  });
  return refresh();
}
