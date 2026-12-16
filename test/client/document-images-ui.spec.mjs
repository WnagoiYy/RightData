import { test, expect, chromium } from '../../client/node_modules/@playwright/test/index.mjs';
import { installNativeMock } from './mock-native.mjs';

async function documentSession(page, username, password) {
  const transport = await page.context().newPage();
  await transport.goto(process.env.DOC_TEST_URL + '/api/probe');
  const call = input => transport.evaluate(async ({ path, method, token, query, body }) => {
    const url = new URL(path, location.origin);
    url.search = new URLSearchParams(query);
    const res = await fetch(url, {
      method: method || 'GET',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body ?? undefined),
    });
    return { status: res.status, data: await res.json(), headers: {} };
  }, input);
  const login = await call({ path: '/api/v1/auth/login', method: 'POST', body: { username, password } });
  expect(login.status).toBe(200);
  const { user, accessToken } = login.data.data;
  const control = await installNativeMock(page);
  Object.assign(control.user, user);
  control.backendRequest = async input => {
    const result = await call({ ...input, token: accessToken });
    if (result.status !== 200) console.log(input.path, result.status, result.data.message);
    return result;
  };
  await page.goto(new URL('/#knowledge', process.env.RIGHTDATA_CLIENT_URL).href);
  await page.bringToFront();
}

test('文档粘贴、拖入和选择图片，另一账号重新读取并放大', async ({ page, browser }) => {
  test.skip(!process.env.DOC_TEST_URL, '需要独立测试服务端');
  test.setTimeout(180000);
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0,160)); });
  const title = '图片验证' + Date.now();
  await documentSession(page, 'admin', process.env.DOC_TEST_ADMIN);
  await page.getByRole('button', { name: '新建文档' }).click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel('文档名').fill(title);
  const area = modal.locator('textarea').first();
  await area.fill('截图前后');
  const png = await area.evaluate(async el => {
    el.setSelectionRange(3,3);
    const canvas = document.createElement('canvas');
    canvas.width=128; canvas.height=52;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#2468d8'; ctx.fillRect(0,0,128,52);
    ctx.fillStyle='white'; ctx.fillText('RightData',12,30);
    const file = await new Promise(resolve => canvas.toBlob(resolve));
    const transfer = new DataTransfer();
    transfer.items.add(new File([file], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles:true, cancelable:true }));
    return canvas.toDataURL().split(',')[1];
  });
  await expect(area).toHaveValue(/^截图前!\[图片\]\(rd-image\/[0-9a-f]{32}\)后$/);
  await expect(modal.locator('.wmde-markdown img')).toHaveCount(1);
  await area.evaluate((el, data) => {
    const transfer=new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))], 'drop.png', { type:'image/png' }));
    el.dispatchEvent(new DragEvent('drop',{ dataTransfer:transfer, bubbles:true, cancelable:true }));
  },png);
  const chooser = page.waitForEvent('filechooser');
  await modal.getByRole('button',{name:'插入图片'}).click();
  await (await chooser).setFiles({ name:'pick.png',mimeType:'image/png',buffer:Buffer.from(png,'base64') });
  await expect(modal.locator('.wmde-markdown img')).toHaveCount(3);
  await modal.getByRole('button',{name:/确\s*定/}).click();
  await expect(modal).toBeHidden();
  expect(errors).toEqual([]);
  const reader = process.env.DOC_READER_CDP ? await chromium.connectOverCDP(process.env.DOC_READER_CDP) : browser;
  const context = await reader.newContext();
  try {
    const other = await context.newPage();
    // The lab PC's standalone Edge 92 predates Object.hasOwn (used by the syntax highlighter).
    await other.addInitScript(() => {
      Object.hasOwn ??= (object, key) => Object.prototype.hasOwnProperty.call(object, key);
    });
    other.on('pageerror', err => console.log('reader error',err.message.slice(0,150)));
    await documentSession(other,'test',process.env.DOC_TEST_READER);
    await other.waitForFunction(name => [...document.querySelectorAll('button')].some(b=>b.textContent.trim()===name),title);
    await other.evaluate(name=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===name).click(),title);
    await expect.poll(()=>other.evaluate(data=>{
      const nodes=[...document.querySelectorAll('.ant-modal .wmde-markdown img')];
      return nodes.length===3 && nodes.every(n=>n.naturalWidth===128 && n.naturalHeight===52 && n.src==='data:image/png;base64,'+data);
    },png)).toBe(true);
    await other.evaluate(()=>document.querySelector('.ant-modal .wmde-markdown img').click());
    await expect.poll(() => other.evaluate(() => [...document.querySelectorAll('img')].some(img =>
      !img.closest('.wmde-markdown') && img.naturalWidth===128 && img.getBoundingClientRect().width>0 && getComputedStyle(img).visibility==='visible'))).toBe(true);
  } finally { await context.close(); if(reader!==browser) await reader.close(); }
});
