import {browser} from 'wxt/browser';
import {aiDefaults,endpoint,streamChat,SYSTEM_PROMPT,upgradeAiSettings,type Provider} from '../../src/ai';
import {loadAiSettings,saveAiSettings} from '../../src/ai-settings-store';
import './style.css';
if(new URLSearchParams(location.search).has('embed'))document.documentElement.classList.add('embedded');
const input=(id:string)=>document.getElementById(id) as HTMLInputElement;
const provider=document.getElementById('provider') as HTMLSelectElement,form=document.getElementById('settings') as HTMLFormElement,status=document.getElementById('status')!;
let settings=aiDefaults(),current:Provider='deepseek';
function capture(){settings.profiles[current]={baseUrl:input('base').value.trim(),model:input('model').value.trim(),apiKey:input('key').value.trim(),thinking:input('thinking').checked};settings.systemPrompt=input('prompt').value;}
function render(){const p=settings.profiles[current];input('base').value=p.baseUrl;input('model').value=p.model;input('key').value=p.apiKey;input('thinking').checked=p.thinking;input('thinking').disabled=current!=='deepseek';input('prompt').value=settings.systemPrompt;}
const loaded=await loadAiSettings();
if(loaded){settings=upgradeAiSettings(loaded);if(settings!==loaded)await saveAiSettings(settings);}
current=settings.provider;provider.value=current;render();
provider.addEventListener('change',()=>{capture();current=provider.value as Provider;settings.provider=current;render();status.textContent='';});
document.getElementById('reset')!.addEventListener('click',()=>{input('prompt').value=SYSTEM_PROMPT;});
async function save(){
  capture();if(!settings.profiles[current].model)throw new Error('请输入默认模型');
  const origin=new URL(endpoint(settings.profiles[current].baseUrl)).origin+'/*';
  // Called directly by a user click so optional host access is requested for this API only.
  const allowed=await browser.permissions.request({origins:[origin]});
  if(!allowed)throw new Error('未允许访问该 API 地址');
  await saveAiSettings(settings);
}
form.addEventListener('submit',e=>{e.preventDefault();void save().then(()=>{status.textContent='已保存';}).catch(e=>{status.textContent=e.message;});});
document.getElementById('test')!.addEventListener('click',()=>{
  const controls=[...form.querySelectorAll<HTMLButtonElement>('button')];controls.forEach(b=>b.disabled=true);status.textContent='正在测试…';
  void(async()=>{try{await save();await streamChat(settings,[{role:'user',content:'返回 SELECT 1 AS ok;'}],AbortSignal.timeout(60000),()=>{});status.textContent='连接成功';}catch(e){status.textContent=e instanceof Error?e.message:'连接失败';}finally{controls.forEach(b=>b.disabled=false);}})();
});
