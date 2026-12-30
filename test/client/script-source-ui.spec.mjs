import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

test('脚本数据源切换示例、预览和 AI 上下文只使用变量名', async ({page}) => {
  const control = await installNativeMock(page);
  control.systemItems = [
    {id:'page:development',page:'development',name:'数据开发'},
    {id:'page:agent',page:'agent',name:'AI 助手',hidden:true},
  ];
  control.environment = {REPORT_TOKEN:'secret-marker', PRIVATE:'private-marker'};
  control.requestHandlers = new Map([
    ['/api/v1/datasets/rights-db/tables', () => ({tables:['orders']})],
    ['/api/v1/datasets/rights-db/tables/orders/schema', () => ({fields:[{name:'stat_date',dataType:'DATE'},{name:'城市',dataType:'VARCHAR'}]})],
  ]);
  const requests=[];
  control.development = q => {
    requests.push(q);
    if(q.action==='script_dates') return {taskid:q.date};
    if(q.action==='preview') return {columns:['城市'],rows:[{城市:'贵阳'}]};
    return [];
  };
  await page.addInitScript(() => {
    window.__rightdataTestAgent = async (name,args) => {
      if(name==='agent_send') {
        window.scriptPage = args.request.page;
        return {previousId:null,userId:'user',thread:{id:args.request.threadId,title:'脚本'},reply:{role:'assistant',text:'```python\ndef main(ctx): return []\n```'}};
      }
      return [];
    };
  });
  await page.goto('/#development');
  const button = name=>page.getByRole('button',{name});
  await button(/新建任务/).click();
  await expect(page.locator('.dev-body [role=tab]')).toHaveCount(0);
  await expect(page.locator('.dev-first button')).toHaveCount(4);
  await button('添加脚本').click();
  await expect(page.locator('.dev-body [role=tab]')).toHaveCount(1);
  await expect(page.getByText('QuickJS',{exact:true}).first()).toBeVisible();
  await expect(page.locator('.dev-check')).toHaveCount(0);
  await expect(page.locator('.dev-sql .monaco-editor')).toBeVisible();
  await button('示例').click();
  await page.getByRole('menuitem',{name:/异步导出/}).click();
  await page.getByRole('combobox',{name:'环境变量'}).click();
  await page.locator('.ant-select-item-option').getByText('REPORT_TOKEN',{exact:true}).click();
  await page.keyboard.press('Escape');
  await button('测试脚本').click();
  await expect.poll(()=>requests.filter(q=>q.action==='preview').length).toBe(1);
  const src=requests.find(q=>q.action==='preview').job.sources[0];
  expect(src.language).toBe('javascript');
  expect(src.script).toContain('http.xlsx');
  expect(src.variables).toEqual(['REPORT_TOKEN']);
  expect(JSON.stringify(src)).not.toContain('secret-marker');
  await expect(page.getByText('贵阳',{exact:true}).first()).toBeVisible();
  await page.getByRole('combobox',{name:'脚本语言'}).click();
  await page.locator('.ant-select-item-option').getByText('本机 Python',{exact:true}).click();
  await button('测试脚本').click();
  await expect.poll(()=>requests.filter(q=>q.action==='preview').length).toBe(2);
  expect(requests.filter(q=>q.action==='preview')[1].job.sources[0].script).toContain('def main(ctx)');
  await button(/AI 生成/).click();
  const input=page.getByPlaceholder('给 AI 助手发消息');
  await input.fill('生成账期采集脚本');
  await input.press('Enter');
  await expect.poll(()=>page.evaluate(()=>window.scriptPage?.details.language)).toBe('python');
  const details=await page.evaluate(()=>window.scriptPage.details);
  expect(details.variables).toEqual(['REPORT_TOKEN']);
  expect(details.dates.taskid).toMatch(/^\d{8}$/);
  expect(details.script).toBeUndefined();
  expect(JSON.stringify(details)).not.toContain('secret-marker');
  await expect(button('复制脚本')).toBeVisible();
  await button('收起 AI 助手').click();
  await page.getByLabel('任务名称',{exact:true}).fill('脚本采集');
  await page.getByLabel('目标数据库',{exact:true}).click();
  await page.locator('.ant-select-item-option:visible').filter({hasText:'权益业务库'}).first().click();
  await page.getByLabel('目标表',{exact:true}).click();
  await page.locator('.ant-select-item-option:visible').filter({hasText:'orders'}).first().click();
  await expect(page.getByText(/stat_date · DATE/).first()).toBeVisible();
  await button(/保存/).first().click();
  await expect.poll(()=>requests.find(q=>q.action==='save')?.job.sources.map(s=>s.type)).toEqual(['script']);
});
