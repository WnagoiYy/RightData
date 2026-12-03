// Port of the JDBC driver's lexer and ORDER BY rebinding. Not a database
// permission boundary: unknown shapes fail closed in LISTAGG mode.
export interface Token { text:string; start:number; end:number; depth:number; kind:'word'|'id'|'string'|'number'|'symbol' }
export interface Query { source:string; ordering:Token[][] }
const writes=new Set('ALTER CALL COPY CREATE DELETE DROP EXEC EXECUTE GRANT INSERT LOAD MERGE REPLACE REVOKE TRUNCATE UNLOAD UPDATE UPSERT INTO EXPORT NEXTVAL SETVAL'.split(' '));
const orderWords=new Set('CASE WHEN THEN ELSE END NULL IS NOT AND OR TRUE FALSE BETWEEN IN LIKE ILIKE ASC DESC CURRENT_DATE CURRENT_TIMESTAMP'.split(' '));
const is=(t:Token|undefined,s:string)=>t?.kind==='word'&&t.text.toUpperCase()===s;
export function lex(sql:string):Token[]{
  const out:Token[]=[];let depth=0;
  for(let i=0;i<sql.length;){
    const c=sql[i]!;
    if(/\s/.test(c)){i++;continue;}
    if(sql.startsWith('--',i)){const e=sql.indexOf('\n',i+2);i=e<0?sql.length:e;continue;}
    if(sql.startsWith('/*',i)){const e=sql.indexOf('*/',i+2);if(e<0)throw new Error('SQL 注释未闭合');if(/ENABLE_WITH_CLAUSE_MATERIALIZATION/i.test(sql.slice(i,e)))throw new Error('不支持 WITH 物化提示');i=e+2;continue;}
    const start=i;let kind:Token['kind']='symbol';
    if(c==="'"||c==='"'){
      i++;let closed=false;while(i<sql.length){if(sql[i++]===c){if(sql[i]===c){i++;continue;}closed=true;break;}}
      if(!closed)throw new Error('SQL 引号未闭合');
      const last=out.at(-1);if(c==="'"&&last?.end===start&&is(last,'E'))throw new Error('请使用标准字符串字面量，不支持 E 字符串');
      kind=c==="'"?'string':'id';
    }else if(/[\p{L}_]/u.test(c)){i++;while(i<sql.length&&/[\p{L}\p{N}_$]/u.test(sql[i]!))i++;kind='word';}
    else if(/\d/.test(c)){i+=/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(sql.slice(i))![0].length;kind='number';}
    else{
      if(c==='$'||c==='\\'||c==='`')throw new Error('不支持的 SQL 引号或转义，请使用标准 SQL');
      if(['||','::','>=','<=','<>','!=','<<','>>'].includes(sql.slice(i,i+2)))i+=2;
      else{if(c===')'){depth--;if(depth<0)throw new Error('SQL 括号不匹配');}i++;}
    }
    out.push({text:sql.slice(start,i),start,end:i,depth,kind});if(c==='(')depth++;
  }
  if(depth!==0)throw new Error('SQL 括号不匹配');return out;
}
export function parseQuery(sql:string):Query{
  if(!sql.trim()||sql.length>200000)throw new Error('SQL 为空或超过 200000 字符');
  if(sql.includes('${'))throw new Error('SQL 包含尚未替换的变量');
  const tokens=lex(sql);if(!is(tokens[0],'SELECT')&&!is(tokens[0],'WITH'))throw new Error('不限行查询仅支持单条 SELECT 或 WITH 查询');
  let end=sql.length;
  tokens.forEach((t,i)=>{
    if(t.text===';'){if(i!==tokens.length-1||t.depth!==0)throw new Error('请每次执行一条 SQL，或选中需要执行的语句');end=t.start;}
    if(t.kind==='word'&&writes.has(t.text.toUpperCase())&&!(is(t,'REPLACE')&&tokens[i+1]?.text==='('))throw new Error('该语句不属于只读查询');
  });
  const ordering:Token[][]=[];
  for(let i=0;i+1<tokens.length;i++){
    if(tokens[i]!.depth!==0||!is(tokens[i],'ORDER')||!is(tokens[i+1],'BY'))continue;
    let term:Token[]=[];
    for(let j=i+2;j<tokens.length;j++){
      const t=tokens[j]!;
      if(t.depth===0&&(is(t,'LIMIT')||is(t,'OFFSET')||is(t,'FETCH')||t.text===';'))break;
      if(t.depth===0&&t.text===','){if(!term.length)throw new Error('ORDER BY 表达式为空');ordering.push(term);term=[];}else term.push(t);
    }
    if(!term.length)throw new Error('ORDER BY 表达式为空');ordering.push(term);break;
  }
  return {source:sql.slice(0,end).trim(),ordering};
}
export const identifier=(s:string)=>'"'+s.replaceAll('"','""')+'"';
export function literal(s:string){
  if(s.length===1&&(s.charCodeAt(0)<32||s.charCodeAt(0)===127))return `E'\\${s.charCodeAt(0).toString(8).padStart(3,'0')}'`;
  return "'"+s.replaceAll("'","''")+"'";
}
function rebind(tokens:Token[],columns:string[],alias:string):string{
  if(tokens.length===1&&tokens[0]!.kind==='number'&&/^\d+$/.test(tokens[0]!.text)){
    const col=columns[Number(tokens[0]!.text)-1];if(col===undefined)throw new Error('ORDER BY 序号超出结果列范围');return `${alias}.${identifier(col)}`;
  }
  const parts:string[]=[];
  for(let i=0;i<tokens.length;i++){
    let t=tokens[i]!;
    if(t.kind!=='word'&&t.kind!=='id'){parts.push(t.text);continue;}
    if(t.kind==='word'&&orderWords.has(t.text.toUpperCase())){parts.push(t.text);continue;}
    const path=[t.text];
    while(tokens[i+1]?.text==='.'&&['word','id'].includes(tokens[i+2]?.kind||'')){i+=2;t=tokens[i]!;path.push(t.text);}
    if(tokens[i+1]?.text==='('){parts.push(path.join('.'));continue;}
    const name=t.kind==='id'?t.text.slice(1,-1).replaceAll('""','"'):t.text;
    const matches=columns.filter(c=>t.kind==='id'?c===name:c.toLowerCase()===name.toLowerCase());
    if(matches.length!==1)throw new Error('排序字段必须出现在结果列中；请给排序表达式增加输出别名');
    parts.push(`${alias}.${identifier(matches[0]!)}`);
  }return parts.join(' ');
}
export function ordering(q:Query,columns:string[],alias='src'){
  const win:string[]=[],ordinary:string[]=[];
  for(const raw of q.ordering){
    const term=[...raw];let direction='',nulls='';
    if(is(term.at(-2),'NULLS')){nulls=term.pop()!.text.toUpperCase();term.pop();if(!['FIRST','LAST'].includes(nulls))throw new Error('不支持的 NULLS 排序');}
    if(is(term.at(-1),'ASC')||is(term.at(-1),'DESC'))direction=' '+term.pop()!.text.toUpperCase();
    if(!term.length)throw new Error('ORDER BY 表达式为空');const expr=rebind(term,columns,alias);
    win.push(expr+direction+(nulls?' NULLS '+nulls:''));
    if(nulls)ordinary.push(`CASE WHEN ${expr} IS NULL THEN ${nulls==='FIRST'?'0 ELSE 1':'1 ELSE 0'} END`);
    ordinary.push(expr+direction);
  }return {window:win.join(', '),query:ordinary.join(', ')};
}
export function ordinarySql(sql:string){
  const tokens=lex(sql);
  if(is(tokens[0],'WITH'))return `SELECT * FROM (\n${parseQuery(sql).source}\n) AS q`;
  return sql;
}
