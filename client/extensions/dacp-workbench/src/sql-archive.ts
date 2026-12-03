import JSZip from 'jszip';
export interface SavedSql {title:string;sql:string}
export interface SavedPage<T extends SavedSql=SavedSql> {entries:T[];total:number;last:boolean}
export async function collectSavedSql<T extends SavedSql>(fetchPage:(page:number)=>Promise<SavedPage<T>>,progress:(count:number,total:number)=>void=()=>{}){
  const entries:T[]=[];let expected:number|undefined,bytes=0;
  for(let page=0;page<10000;page++){
    const data=await fetchPage(page);
    if(!Number.isSafeInteger(data.total)||data.total<0)throw new Error('无法确认 SQL 总数，请重新加载');
    if(expected===undefined)expected=data.total;
    if(data.total!==expected)throw new Error('已保存 SQL 在加载期间发生变化，请重试');
    for(const item of data.entries){bytes+=new TextEncoder().encode(item.sql).length;if(bytes>100*1024*1024)throw new Error('SQL 文件总量超过 100 MiB，已停止加载');entries.push(item);}
    progress(entries.length,expected);
    if(entries.length>expected)throw new Error('SQL 数量校验失败，请重新加载');
    if(data.last){if(entries.length!==expected)throw new Error('SQL 未全部加载，请重试');return entries;}
    if(!data.entries.length)throw new Error('SQL 分页结果不完整，请重新加载');
  }
  throw new Error('SQL 页数超出支持范围，已停止加载');
}
export async function buildSqlZip(entries:SavedSql[]){
  const zip=new JSZip(),width=Math.max(4,String(entries.length).length);
  entries.forEach((entry,index)=>{
    if(typeof entry.sql!=='string'||typeof entry.title!=='string')throw new Error('SQL 文件内容无效');
    const title=Array.from(entry.title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'')).slice(0,100).join('')||'未命名';
    zip.file(`${String(index+1).padStart(width,'0')}_${title.replace(/\.sql$/i,'')}.sql`,entry.sql);
  });
  return zip.generateAsync({type:'uint8array',compression:'DEFLATE'});
}
