import {expandDates} from './dates';
import {ordinarySql} from './sql';
import {runListagg,type ListaggOptions} from './listagg';
import type {QueryTable} from './types';
export interface NativeResult {success:boolean;titles?:string[];datas?:unknown[];msg?:string;runSql?:string;[key:string]:unknown}
export interface NativeResponse {data:unknown;headers?:Record<string,string>;request?:{responseURL?:string};[key:string]:unknown}
export class AuthenticationError extends Error {}
export function nativeResults(response:NativeResponse,allowStatementErrors=false):NativeResult[]{
  const data=response.data as {success?:boolean;results?:NativeResult[];msg?:string}|string;
  if(response.request?.responseURL?.includes('/login')||response.headers?.redirect==='true'||typeof data==='string')throw new AuthenticationError('DACP 登录已失效，请重新登录后再查询');
  if(!data||(data.success!==true&&!(allowStatementErrors&&Array.isArray(data.results)&&data.results.length)))throw new Error(data?.msg||'DACP 查询失败');
  if(!Array.isArray(data.results))throw new Error('DACP 返回结果格式异常');
  if(!allowStatementErrors)for(const result of data.results)if(!result.success)throw new Error(result.msg||'SQL 执行失败');
  return data.results;
}
export function resultTable(result:NativeResult):QueryTable{
  const columns=(result.titles||[]).map(String);
  if(!Array.isArray(result.datas))return {columns,rows:[]};
  const rows=result.datas.map(row=>{
    if(!Array.isArray(row)&&(row==null||typeof row!=='object'))throw new Error('DACP 结果行格式异常');
    return columns.map((c,i)=>{
      const v=Array.isArray(row)?row[i]:(row as Record<string,unknown>)[c];
      if(v===undefined)throw new Error('DACP 结果缺少字段，未返回部分数据');return v===null?null:String(v);
    });
  });return {columns,rows};
}
export interface ExecuteOptions {sql:string;date:string;mode:'normal'|'listagg';limit:number;listagg:ListaggOptions}
export async function execute(options:ExecuteOptions,send:(sql:string,limit:number)=>Promise<NativeResponse>){
  const expanded=expandDates(options.sql,options.date);
  if(options.mode==='normal'){
    const response=await send(ordinarySql(expanded.sql),Math.min(20,Math.max(1,Math.floor(options.limit)||20)));
    const tables=nativeResults(response,true).map(result=>result.success&&Array.isArray(result.titles)&&Array.isArray(result.datas)?resultTable(result):undefined);
    return {response,tables,date:expanded.date,expanded:expanded.sql};
  }
  let lastResponse:NativeResponse|undefined;
  const table=await runListagg(expanded.sql,async(sql,limit)=>{
    lastResponse=await send(sql,limit);const results=nativeResults(lastResponse);
    if(results.length!==1)throw new Error('查询应返回单个结果集');return resultTable(results[0]!);
  },options.listagg);
  const result:NativeResult={success:true,titles:table.columns,datas:table.rows.map(r=>Object.fromEntries(table.columns.map((c,i)=>[c,r[i]]))),runSql:expanded.sql};
  const response:NativeResponse={...lastResponse!,data:{success:true,results:[result]}};
  return {response,tables:[table],date:expanded.date,expanded:expanded.sql};
}
