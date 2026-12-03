import {browser} from 'wxt/browser';
import {AI_KEY,type AiSettings} from './ai';

// IndexedDB belongs to the extension origin. Content scripts use the page's
// origin, so credentials stay isolated even without storage.setAccessLevel.
const DB_NAME='dacp-private-settings',STORE='settings';
let migration:Promise<void>|undefined;

function openDatabase():Promise<IDBDatabase>{
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB_NAME,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(STORE);
    request.onerror=()=>reject(request.error||new Error('AI 配置存储打开失败'));
    request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();resolve(db);};
  });
}

async function access<T>(mode:IDBTransactionMode,operation:(store:IDBObjectStore)=>IDBRequest<T>):Promise<T>{
  const db=await openDatabase();
  return new Promise<T>((resolve,reject)=>{
    const transaction=db.transaction(STORE,mode);
    let result:T;
    const request=operation(transaction.objectStore(STORE));
    request.onsuccess=()=>{result=request.result;};
    transaction.oncomplete=()=>{db.close();resolve(result);};
    transaction.onabort=()=>{db.close();reject(transaction.error||request.error||new Error('AI 配置存储失败'));};
  });
}

async function migrateLegacy(){
  const legacy=(await browser.storage.local.get(AI_KEY))[AI_KEY] as AiSettings|undefined;
  if(!legacy)return;
  const db=await openDatabase();
  await new Promise<void>((resolve,reject)=>{
    const transaction=db.transaction(STORE,'readwrite'),store=transaction.objectStore(STORE);
    const request=store.get(AI_KEY);
    request.onsuccess=()=>{if(request.result===undefined)store.put(legacy,AI_KEY);};
    transaction.oncomplete=()=>{db.close();resolve();};
    transaction.onabort=()=>{db.close();reject(transaction.error||new Error('AI 配置迁移失败'));};
  });
  // Remove the old copy only after the private transaction commits.
  await browser.storage.local.remove(AI_KEY);
}

function ready(){
  return migration??=migrateLegacy().catch(error=>{migration=undefined;throw error;});
}

export async function loadAiSettings():Promise<AiSettings|undefined>{
  await ready();
  return access('readonly',store=>store.get(AI_KEY));
}

export async function saveAiSettings(settings:AiSettings):Promise<void>{
  await ready();
  await access('readwrite',store=>store.put(settings,AI_KEY));
}
