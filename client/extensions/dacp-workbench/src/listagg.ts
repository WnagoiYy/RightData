import {DEFAULT_QUERY_LIMIT} from './query-limit';
import {identifier,literal,ordering,parseQuery,type Query} from './sql';
import type {QueryTable} from './types';
export const MAX_LENGTH=32_000_000;
export const FORMAT='ordinal-mask-v1';
export const ENVELOPE=['__dacp_payload','__dacp_format','__dacp_rows','__dacp_bytes','__dacp_collisions','__dacp_oversize'];
export interface ListaggOptions {limit:number;rowSeparator:string;columnSeparator:string;maxLength:number}
export const defaults:ListaggOptions={limit:DEFAULT_QUERY_LIMIT,rowSeparator:'\x1e',columnSeparator:'\x1f',maxLength:MAX_LENGTH};
export const bytes=(s:string)=>new TextEncoder().encode(s).length;
export function checkOptions(o:ListaggOptions){
  if(!Number.isSafeInteger(o.limit)||o.limit<1||o.limit>1000000)throw new Error('查询行数应为 1–1000000');
  const [r,c]=[o.rowSeparator,o.columnSeparator];
  if([...r].length!==1||[...c].length!==1||r===c||/[\d\0\\]/.test(r+c))throw new Error('行、列分隔符须是不同的单个字符，不能使用数字、反斜杠或空字符');
  if(!Number.isInteger(o.maxLength)||o.maxLength<1||o.maxLength>MAX_LENGTH)throw new Error('聚合最大长度超出范围');
}
export function metadataSql(q:Query){return `SELECT * FROM (\n${q.source}\n) AS __dacp_metadata LIMIT 0`;}
export function aggregateSql(q:Query,columns:string[],options:ListaggOptions=defaults){
  checkOptions(options);
  if(!columns.length||new Set(columns.map(c=>c.toLowerCase())).size!==columns.length)throw new Error('查询需要唯一的输出列名，请增加别名');
  const o=ordering(q,columns);let ordinal='__dacp_jdbc_ordinal';while(columns.includes(ordinal))ordinal+='_';
  const ranked=`SELECT src.*, ROW_NUMBER() OVER (${o.window?'ORDER BY '+o.window:''}) AS ${identifier(ordinal)} FROM (\n${q.source}\n) AS src${o.query?' ORDER BY '+o.query:''} LIMIT ${options.limit}`;
  const values:string[]=[],nulls:string[]=[],lengths:string[]=[],conflicts:string[]=[],oversize:string[]=[];
  for(const column of columns){
    const ref=`r.${identifier(column)}`,value=`IFNULL(CAST(${ref} AS VARCHAR(65000)), '')`,full=`IFNULL(CAST(${ref} AS LONG VARCHAR(32000000)), '')`;
    values.push(value);nulls.push(`CASE WHEN ${ref} IS NULL THEN '1' ELSE '0' END`);lengths.push(`OCTET_LENGTH(${full})`);
    conflicts.push(`INSTRB(${value}, ${literal(options.rowSeparator)}) > 0 OR INSTRB(${value}, ${literal(options.columnSeparator)}) > 0`);
    oversize.push(`OCTET_LENGTH(${full}) > 65000`);
  }
  const ord=`CAST(r.${identifier(ordinal)} AS VARCHAR(20))`,sep=` || ${literal(options.columnSeparator)} || `;
  const payload=ord+sep+'('+nulls.join(' || ')+')'+sep+values.join(sep)+sep+"'0'";
  const encoded=`SELECT ${payload} AS __v, ${lengths.join(' + ')} + ${(columns.length+2)*bytes(options.columnSeparator)} + ${columns.length+1} + OCTET_LENGTH(${ord}) AS __bytes, CASE WHEN ${conflicts.join(' OR ')} THEN 1 ELSE 0 END AS __collision, CASE WHEN ${oversize.join(' OR ')} THEN 1 ELSE 0 END AS __oversize FROM (\n${ranked}\n) AS r`;
  return `SELECT LISTAGG(__v USING PARAMETERS max_length=${options.maxLength}, separator=${literal(options.rowSeparator)}, on_overflow='ERROR') AS __dacp_payload, '${FORMAT}' AS __dacp_format, COUNT(*) AS __dacp_rows, COALESCE(SUM(__bytes), 0) + CASE WHEN COUNT(*) > 0 THEN (COUNT(*) - 1) * ${bytes(options.rowSeparator)} ELSE 0 END AS __dacp_bytes, COALESCE(SUM(__collision), 0) AS __dacp_collisions, COALESCE(SUM(__oversize), 0) AS __dacp_oversize FROM (\n${encoded}\n) AS __dacp_encoded`;
}
const corrupt=(s:string)=>new Error(`查询结果不完整：${s}，未返回部分数据`);
export function decode(table:QueryTable,columns:string[],options:ListaggOptions=defaults):QueryTable{
  checkOptions(options);
  if(table.columns.length!==ENVELOPE.length||table.rows.length!==1||table.rows[0]!.length!==ENVELOPE.length)throw corrupt('缺少校验字段');
  const fields=Object.fromEntries(table.columns.map((c,i)=>[c.toLowerCase(),table.rows[0]![i]]));
  if(!ENVELOPE.every(c=>c in fields))throw corrupt('校验字段不匹配');
  const number=(key:string)=>{const value=fields[key];if(value==null||!/^\d+(?:\.0+)?$/.test(String(value)))throw corrupt('非法计数');const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw corrupt('非法计数');return n;};
  const count=number('__dacp_rows'),length=number('__dacp_bytes');
  if(number('__dacp_collisions'))throw new Error('结果包含行或列分隔符，请在设置中更换分隔符后重试');
  if(number('__dacp_oversize'))throw new Error('存在超过 65000 字节的单元格，请缩小查询字段');
  if(count>options.limit)throw corrupt('行数超过上限');
  if(length>options.maxLength)throw new Error('结果超过 32000000 字节，请减少行数或字段');
  if(fields.__dacp_format!==FORMAT)throw corrupt('记录格式不匹配');
  const payload=fields.__dacp_payload;
  if(!count){if(length!==0||(payload!=null&&payload!==''))throw corrupt('空结果长度不一致');return {columns,rows:[]};}
  if(payload==null||bytes(payload)!==length)throw corrupt('UTF-8 字节长度不一致');
  const records=payload.split(options.rowSeparator);if(records.length!==count)throw corrupt('行数不一致');
  const ordered=new Array<(string|null)[]>(count);
  for(const record of records){
    const cells=record.split(options.columnSeparator);
    if(cells.length!==columns.length+3||cells[1]!.length!==columns.length||cells.at(-1)!=='0')throw corrupt('列数或结束标记不一致');
    const n=Number(cells[0]);if(!/^\d+$/.test(cells[0]!)||!Number.isSafeInteger(n)||n<1||n>count||ordered[n-1]!==undefined)throw corrupt('行序号不完整');
    const values=columns.map((_,i)=>{const flag=cells[1]![i];if(flag!=='0'&&flag!=='1')throw corrupt('NULL 标记无效');if(flag==='1'&&cells[i+2]!=='')throw corrupt('NULL 标记与值冲突');return flag==='1'?null:cells[i+2]!;});
    ordered[n-1]=values;
  }return {columns,rows:ordered};
}
export async function runListagg(sql:string,send:(sql:string,limit:number)=>Promise<QueryTable>,options:ListaggOptions=defaults){
  checkOptions(options);const query=parseQuery(sql),metadata=await send(metadataSql(query),1);
  const result=await send(aggregateSql(query,metadata.columns,options),1);return decode(result,metadata.columns,options);
}
