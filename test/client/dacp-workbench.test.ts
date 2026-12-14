import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, FORMAT, ENVELOPE, decode, aggregateSql } from '../../client/extensions/dacp-workbench/src/listagg';
import { AuthenticationError, executeOnMarket } from '../../client/extensions/dacp-workbench/src/engine';
import { parseQuery } from '../../client/extensions/dacp-workbench/src/sql';
import { markets, marketRoutes } from '../../client/extensions/dacp-workbench/src/markets';
import { queryLimit } from '../../client/extensions/dacp-workbench/src/query-limit';
import { dateVariableReference } from '../../client/extensions/dacp-workbench/src/date-catalog';

const options = { sql: "SELECT '${taskid}' AS period", date: '2026-12-08', mode: 'listagg' as const, limit: 100000, listagg: defaults };
const context = { dsName: markets[1].value, dsSchema: 'gz999', env: 'prod', runEnv: 'METADBS', teamName:'qa' };
const closed = { data: {success:false,results:[{success:false,msg:'The connection is closed.'}]} };
const member = async () => ({ data: {team:{teamName:'qa'}} });
const result = (titles:string[], values:unknown[][]) => ({data:{success:true,results:[{success:true,titles,datas:values}]}});
const data = '2\x1f0\x1f贵阳\x1f0\x1e1\x1f0\x1f0001\x1f0';
const envelope = [data,FORMAT,'2',String(Buffer.byteLength(data)),'0','0'];

test('新建查询默认十万行，原生模式仍受原生上限保护', () => {
  assert.equal(defaults.rowSeparator,'\x1e');
  assert.equal(defaults.columnSeparator,'\x1f');
  assert.equal(queryLimit(undefined,'listagg'),100000);
  assert.equal(queryLimit(undefined,'normal'),20);
  assert.equal(queryLimit(7,'listagg'),7);
  const sql = aggregateSql(parseQuery('SELECT 1 AS x'),['x']);
  assert.match(sql,/LIMIT 100000\b/);
  assert.ok(sql.includes("E'\\036'") && sql.includes("E'\\037'"));
  assert.throws(() => decode({columns:ENVELOPE,rows:[[...envelope.slice(0,-2),'1','0']]},['x']), /分隔符/);
  assert.throws(() => decode({columns:ENVELOPE,rows:[[data.replace('2','1'),...envelope.slice(1)]]},['x']), /行序号/);
  assert.equal(dateVariableReference('2024-12-30').find(v=>v.name==='weeks')?.value,'1');
});

test('切换要先验证登录，重取元数据，按行号解码，保留原配置', async () => {
  let sessions=0;
  const calls:string[]=[];
  const response=await executeOnMarket(options,context,async (sql,limit,route)=>{
    assert.equal(limit,1);
    assert.ok(sql.includes("'20261208'"));
    calls.push([route.dsName,route.env,sql.includes('LISTAGG')?'data':'schema'].join('/'));
    if(calls.length===2 || calls.length===3) return closed;
    if(!sql.includes('LISTAGG')) return result([calls.length===1?'stale':'code'],[]);
    assert.ok(sql.includes('r."code"')&&!sql.includes('r."stale"'));
    return result(ENVELOPE,[envelope]);
  },async()=>{sessions++;return member()});
  assert.equal(sessions,2);
  assert.equal(calls.length,5);
  assert.equal(response.route.dsName,markets[0].value);
  assert.equal(response.switched,true);
  assert.deepEqual(response.tables[0],{columns:['code'],rows:[['0001'],['贵阳']]});
  assert.equal(context.dsName,markets[1].value);
  assert.equal(marketRoutes(context).length,6);
  assert.equal(marketRoutes({...context,dsName:'other'}).length,1);
});

test('登录失效、权限和 SQL 错误不切换，非 LISTAGG 不重放', async () => {
  for(const msg of ['团队没有授权','SQL syntax error','登录失效，连接已关闭']) {
    let calls=0;
    await assert.rejects(executeOnMarket(options,context,async()=>{calls++;return {data:{success:false,msg}}},member));
    assert.equal(calls,1);
  }
  let calls=0;
  const send=async()=>{calls++;return closed};
  await assert.rejects(executeOnMarket(options,context,send,async()=>({data:'login'})),AuthenticationError);
  assert.equal(calls,1);
  calls=0;
  await assert.rejects(executeOnMarket(options,context,send,member), /6 个集市环境/);
  assert.equal(calls,6);
  calls=0;
  await executeOnMarket({...options,mode:'normal'},context,send,member);
  assert.equal(calls,1);
});
