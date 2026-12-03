import type {Context,SqlEntry,QueryTable} from './types';

export interface ToolCall {id:string;type:'function';function:{name:string;arguments:string}}
const str={type:'string'};
const integer={type:'integer',minimum:0};
const tool=(name:string,description:string,properties:Record<string,unknown>,required:string[])=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
export const AI_TOOLS=[
  tool('search_history','搜索扩展记录的最近 500 条执行历史（不含浏览器历史）。返回摘要与 id；完整 SQL 用 read_sql。',{query:str,offset:integer},['query']),
  tool('search_saved_sql','按名称或正文搜索已保存 SQL，排除 SKILL 文档。返回摘要与 id；完整 SQL 用 read_sql。',{query:str,offset:integer},['query']),
  tool('read_sql','读取 search_history/search_saved_sql 返回的记录。较长内容分块返回，按 nextOffset 继续。不能读取 SKILL。',{source:{type:'string',enum:['history','saved']},id:str,offset:integer},['source','id']),
  tool('get_columns','读取当前数据源指定表/视图的字段名、类型和顺序。schema 默认当前模式；kind=auto 同时检查表和视图。',{name:str,schema:str,kind:{type:'string',enum:['table','view','auto']}},['name']),
  tool('list_skills','列出已保存 SQL 中名称严格以 SKILL- 开头的文档，返回 id、名称与简介。',{query:str,offset:integer},[]),
  tool('load_skill','仅加载 list_skills 返回的 SKILL- 文档。不得把普通 SQL 当 Skill。',{id:str},['id']),
];
export const isSkill=(title:string)=>title.startsWith('SKILL-')&&title.slice(6).trim().length>0;
export const toolLabels:Record<string,string>={search_history:'检索执行历史',search_saved_sql:'检索已保存 SQL',read_sql:'读取 SQL',get_columns:'查询字段字典',list_skills:'查找 Skill',load_skill:'加载 Skill'};
export function toolArgs(name:string,raw:string){
  if(raw.length>10000)throw new Error('工具参数过长');
  const definition=AI_TOOLS.find(t=>t.function.name===name);if(!definition)throw new Error('不支持的工具');
  const a=JSON.parse(raw);if(!a||typeof a!=='object'||Array.isArray(a))throw new Error('工具参数必须为对象');
  const props=definition.function.parameters.properties;
  for(const key of Object.keys(a))if(!Object.hasOwn(props,key))throw new Error('未知工具参数：'+key);
  for(const key of definition.function.parameters.required)if(!(key in a))throw new Error('缺少工具参数：'+key);
  for(const [key,value] of Object.entries(a)){
    if(key==='offset'){if(!Number.isSafeInteger(value)||Number(value)<0||Number(value)>2000000)throw new Error('读取位置无效');}
    else if(typeof value!=='string'||value.length>500||value.includes('\0'))throw new Error('工具参数无效：'+key);
  }
  if(a.kind&&!['auto','table','view'].includes(a.kind))throw new Error('对象类型无效');
  if(a.source&&!['saved','history'].includes(a.source))throw new Error('SQL 来源无效');
  return a as Record<string,any>;
}
export function columnsSql(name:string,schema:string,kind='auto'){
  if(!name.trim()||!schema.trim())throw new Error('需要明确表/视图名和 schema');
  if(!['auto','table','view'].includes(kind))throw new Error('对象类型无效');
  const literal=(value:string)=>"'"+value.replace(/'/g,"''")+"'";
  const select=(type:string)=>`SELECT '${type}' AS object_kind, table_schema, table_name, column_name, data_type, ordinal_position FROM v_catalog.${type==='table'?'columns':'view_columns'} WHERE LOWER(table_schema) = LOWER(${literal(schema)}) AND LOWER(table_name) = LOWER(${literal(name)})`;
  return (kind==='auto'?select('table')+' UNION ALL '+select('view'):select(kind))+' ORDER BY object_kind, ordinal_position';
}
export interface ToolData {history:SqlEntry[];saved:SqlEntry[];context:Context;columns:(sql:string)=>Promise<QueryTable>;signal:AbortSignal}
export async function executeAiTool(call:ToolCall,data:ToolData){
  data.signal.throwIfAborted();const a=toolArgs(call.function.name,call.function.arguments),offset=a.offset||0;
  const page=(entries:SqlEntry[],skill=false)=>{
    const query=String(a.query||'').toLocaleLowerCase(),terms=query.split(/\s+/).filter(Boolean);
    const found=entries.filter(e=>terms.every(t=>(e.title+'\n'+e.sql).toLocaleLowerCase().includes(t)));
    const items=found.slice(offset,offset+10).map(e=>({id:e.id,title:e.title,context:e.context,time:e.time,
      ...(skill?{summary:e.sql.replace(/^\s*\/\*\s*/,'').split('\n').filter(line=>line.trim()&&!line.includes('@skill')).slice(0,2).join(' ').slice(0,180)}:{excerpt:e.sql.slice(Math.max(0,e.sql.toLocaleLowerCase().indexOf(terms[0]||'')),Math.max(0,e.sql.toLocaleLowerCase().indexOf(terms[0]||''))+240)})}));
    return {total:found.length,items,nextOffset:offset+items.length<found.length?offset+items.length:null};
  };
  switch(call.function.name){
    case 'search_history':return {...page(data.history.filter(e=>!isSkill(e.title))),scope:'扩展本地最近 500 条执行记录；安装前的执行记录不可用'};
    case 'search_saved_sql':return page(data.saved.filter(e=>!isSkill(e.title)));
    case 'list_skills':return page(data.saved.filter(e=>isSkill(e.title)),true);
    case 'load_skill':{
      const e=data.saved.find(e=>e.id===a.id&&isSkill(e.title));if(!e)throw new Error('只能加载 SKILL- 前缀的已保存文档');
      if(e.sql.length>60000)throw new Error('Skill 超过 60000 字符，请拆分');
      return {title:e.title,content:e.sql};
    }
    case 'read_sql':{
      const e=(a.source==='history'?data.history:data.saved).find(e=>e.id===a.id&&!isSkill(e.title));if(!e)throw new Error('SQL 记录不存在或属于 Skill');
      const content=e.sql.slice(offset,offset+20000);return {title:e.title,context:e.context,content,totalLength:e.sql.length,nextOffset:offset+content.length<e.sql.length?offset+content.length:null};
    }
    case 'get_columns':{
      const table=await data.columns(columnsSql(a.name,a.schema||data.context.dsSchema,a.kind||'auto'));data.signal.throwIfAborted();
      if(table.rows.length>=10000)throw new Error('字段数达到限制，不能确认完整性');
      return {context:data.context,object:a.name,columns:table.columns,rows:table.rows,total:table.rows.length};
    }
    default:throw new Error('不支持的工具');
  }
}
