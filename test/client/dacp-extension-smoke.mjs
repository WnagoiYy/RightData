import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from '../../client/node_modules/playwright/index.mjs';

const extension=path.resolve(import.meta.dirname,'../../client/extensions/dacp-workbench/.output/edge-mv3');
const profile=await mkdtemp(path.resolve(import.meta.dirname,'../runtime/dacp-extension-'));
const url='http://135.10.141.31:9000/dacp/dataquery/data_query';
const fixture=`<div id="main"><div class="edit-tabs"><div class="toolbar"><form>
<div class="el-form-item"><button class="exec">执行</button></div><input value="1000"></form></div></div></div>
<script>
const tab={name:'q',title:'测试',runSql:'SELECT 1',limit:1000,execShow:true,results:[]};
const app=document.querySelector('#main').__vue__={tabData:[tab],tabObj:{q:tab},tabActiveIndex:'q',
  elxDsData:{dsName:'fixture',schema_prod:'fixture'},elxDsParam:{env:'prod'},runEnv:'METADBS',queryIndex:[1],
  $refs:{},saveForm:{},save(){},saveQuery(){},exec(){window.calls++},interruptQuery(){},removeTab(){},
  addQuery(){},resize(){},$nextTick:f=>queueMicrotask(f),$watch:()=>()=>{},$set:(o,k,v)=>o[k]=v};
window.calls=0;
window.addEventListener('keydown',e=>{if(e.key==='F8')app.exec(tab,0)});
window.axios={post:async()=>{throw Error('Unexpected SQL')},get:async()=>({data:{success:true,comments:{content:[],totalElements:0,last:true}}})};
</script>`;
let context;
async function launch(){
  context=await chromium.launchPersistentContext(profile,{executablePath:process.env.DACP_TEST_BROWSER||chromium.executablePath(),
    headless:false,args:['--headless=new','--disable-extensions-except='+extension,'--load-extension='+extension]});
  await context.route('**/*',route=>route.request().url()===url?route.fulfill({contentType:'text/html; charset=utf-8',body:fixture}):route.abort());
  const page=context.pages()[0];
  await page.goto(url);
  await page.waitForSelector('.dplus-native-item button',{timeout:8000});
  return page;
}
try{
  const page=await launch();
  const buttons=page.locator('.dplus-native-item button');
  assert.deepEqual(await buttons.allTextContents(),['执行查询','不限行查询(单SQL)']);
  assert.match(await buttons.first().getAttribute('class'),/dplus-query-primary/);
  assert.match(await buttons.first().getAttribute('title'),/F8/);
  await buttons.first().click();
  await page.keyboard.press('F8');
  await buttons.last().click();
  assert.equal(await page.evaluate(()=>window.calls),3);
  const cookie=async()=> (await context.cookies(url)).find(c=>c.name==='JSESSIONID');
  for(const value of ['test-session-one','test-session-two']){
    await context.addCookies([{name:'JSESSIONID',value,domain:new URL(url).hostname,path:'/dacp',httpOnly:true,sameSite:'Lax'}]);
    for(let i=0;i<60&&(await cookie())?.expires<0;i++)await page.waitForTimeout(100);
    const saved=await cookie();
    assert.equal(saved.value,value);
    assert.ok(saved.httpOnly&&saved.sameSite==='Lax'&&Math.abs(saved.expires-Date.now()/1000-30*86400)<60);
  }
  await context.close();
  await launch();
  assert.equal((await cookie())?.value,'test-session-two');
  await context.clearCookies();
  await context.close();
  await launch();
  assert.equal(await cookie(),undefined);
  console.log('PASS toolbar, F8, cookie rotation, restart and deletion');
}finally{
  await context?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:4});
}
