export function groupSavedSql<T extends {title:string}>(entries:T[],search=''){
  const groups=new Map<string,T[]>(),term=search.trim().toLowerCase();
  for(const entry of entries){
    const dash=entry.title.indexOf('-'),folder=dash<0?'其他':entry.title.slice(0,dash).trim()||'其他';
    if(term&&!entry.title.toLowerCase().includes(term)&&!folder.toLowerCase().includes(term))continue;
    const files=groups.get(folder)||[];files.push(entry);groups.set(folder,files);
  }
  // Preserve server order within each folder and keep the fallback folder last.
  return [...groups].sort(([a],[b])=>a==='其他'?1:b==='其他'?-1:0);
}

export function savedSqlTooltip(userName:string,operationTime:string){
  return `${userName.trim()||'未知用户'}-${operationTime.trim()||'未知时间'}`;
}
