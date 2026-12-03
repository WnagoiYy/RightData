import type {SqlEntry,Workspace,LocalState} from './types';
export interface StoredState {version:1;workspaces:Record<string,Workspace>;recoveries?:Workspace[];history:SqlEntry[];saved:SqlEntry[];savePrefix?:string}
export const emptyState=():StoredState=>({version:1,workspaces:{},recoveries:[],history:[],saved:[]});
export function loadState(state:StoredState,tabId:string):LocalState{
  return {workspace:state.workspaces[tabId]||Object.values(state.workspaces).sort((a,b)=>b.updatedAt-a.updatedAt)[0],recoveries:state.recoveries||[],history:state.history,saved:state.saved,savePrefix:state.savePrefix};
}
export function saveWorkspace(state:StoredState,tabId:string,workspace:Workspace){
  if(!workspace||!Array.isArray(workspace.tabs)||workspace.tabs.length>50)throw new Error('页签缓存格式无效');
  if(workspace.tabs.some(t=>typeof t.sql!=='string'||t.sql.length>200000))throw new Error('单个 SQL 页签不能超过 200000 字符');
  const previous=state.workspaces[tabId];
  if(previous?.tabs.some(t=>!workspace.tabs.some(next=>next.name===t.name))){
    state.recoveries=[previous,...(state.recoveries||[])].slice(0,5);
  }
  state.workspaces[tabId]={...workspace,updatedAt:Date.now()};
  for(const [id] of Object.entries(state.workspaces).sort((a,b)=>b[1].updatedAt-a[1].updatedAt).slice(10))delete state.workspaces[id];
}
export function saveEntry(state:StoredState,entry:SqlEntry,kind:'saved'|'history'){
  if(!entry||typeof entry.sql!=='string'||entry.sql.length>200000||typeof entry.id!=='string')throw new Error('SQL 记录格式无效');
  state[kind]=[entry,...state[kind].filter(e=>e.id!==entry.id)];
  if(kind==='history')state.history=state.history.slice(0,500);
}
