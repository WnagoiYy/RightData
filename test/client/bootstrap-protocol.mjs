import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium, expect } from '../../client/node_modules/@playwright/test/index.mjs';

const backend=JSON.parse((await readFile(process.env.RIGHTDATA_BOOTSTRAP_SESSION,'utf8')).replace(/^\uFEFF/,''));
assert.ok(['http://127.0.0.1:18005','http://127.0.0.1:18006'].includes(backend.baseUrl||backend.address));
const browser=await chromium.connectOverCDP('http://127.0.0.1:9225');
const page=browser.contexts()[0].pages().find(page=>page.url().includes(':1420'));
page.setDefaultTimeout(20000);
const safe=value=>String(value).replace(/http:\/\/rd-screen\.localhost\/[^/]+/g,'http://rd-screen.localhost/[session]');
const events=[],stages=[];
page.on('console',event=>{if(event.type()==='error')events.push({type:'console',message:safe(event.text()),url:safe(event.location().url)});});
page.on('requestfailed',request=>events.push({type:'requestfailed',url:safe(request.url()),error:request.failure()}));
const navigate=async route=>page.evaluate(route=>{location.hash=route;},route);
const invoke=async(command,request)=>page.evaluate(({command,request})=>window.__TAURI_INTERNALS__.invoke(command,request?{request}:undefined),{command,request});
async function logout(){if(await page.locator('.app-shell').isVisible()){await page.locator('.user-button').hover();await page.locator('.ant-dropdown:visible').getByText('退出登录',{exact:true}).click();}await expect(page.locator('.login-page')).toBeVisible();}
async function inspect(label){
  await expect(page.locator('iframe[title="数据大屏"]')).toBeVisible();
  const frame=await (await page.locator('iframe[title="数据大屏"]').elementHandle()).contentFrame();
  let rendered=true;
  try{await expect.poll(()=>frame.locator('body').innerText(),{timeout:12000}).toMatch(/120 条/);}catch{rendered=false;}
  const state=await frame.evaluate(()=>({ready:document.readyState,base:document.baseURI,body:document.body.innerText.slice(0,150),color:getComputedStyle(document.body).backgroundColor,scriptCount:document.scripts.length}));
  const fetchStatus=async(context,url)=>context.evaluate(async url=>{try{const result=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(3000)});return {status:result.status};}catch(error){return {status:0,error:error.message};}},url).catch(error=>({status:0,error:error.message}));
  const [parent,child]=await Promise.all([fetchStatus(page,state.base+'screen.js'),fetchStatus(frame,'./screen.js')]);
  stages.push({label,rendered,...state,base:safe(state.base),parent,child});
  console.log(JSON.stringify({label,rendered,parent,child}));
  if(!rendered)await page.screenshot({path:'test/results/bootstrap-protocol-failure.png',fullPage:true});
}
async function configurationAndScreen(label){
  await navigate('screen-resources');
  await page.locator('.rd-config-name-button').filter({hasText:'履约作战板'}).click();
  await inspect(label+' configuration preview');
  await navigate('overview');await expect(page.locator('iframe')).toHaveCount(0);
  await navigate('screens');await inspect(label+' gallery');
}
try{
  await logout();await page.getByLabel('账号或手机号',{exact:true}).fill(backend.username);await page.getByLabel('密码',{exact:true}).fill(backend.password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.app-shell')).toBeVisible();
  await configurationAndScreen('normal UI');
  for(let round=1;round<=2;round++){
    await invoke('auth_logout');await invoke('auth_login',{username:backend.username,password:backend.password,remember:false});await page.reload();await expect(page.locator('.app-shell')).toBeVisible();
    await configurationAndScreen('native auth and reload '+round);
  }
}catch(error){events.push({type:'harness',error:safe(error.message)});process.exitCode=1;}
finally{
  await writeFile('test/results/bootstrap-protocol.json',JSON.stringify({time:new Date().toISOString(),runtime:browser.version(),stages,events},null,2));
  await logout().catch(()=>{});await browser.close();
}
