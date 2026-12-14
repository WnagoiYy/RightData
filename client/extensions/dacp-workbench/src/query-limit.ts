export const DEFAULT_QUERY_LIMIT=100_000;
export function queryLimit(value:unknown,mode:'normal'|'listagg'){
  const limit=value==null||String(value).trim()===''?DEFAULT_QUERY_LIMIT:Number(value);
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000000)throw new Error('查询条数应为 1–1000000 的整数');
  return mode==='normal'?Math.min(20,limit):limit;
}
