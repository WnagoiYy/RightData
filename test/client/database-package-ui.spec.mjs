import { test, expect } from './cdp-test.mjs'
import { installNativeMock } from './mock-native.mjs'

test('database package requires confirmation and uses a single native file operation', async ({ page }) => {
  const control = await installNativeMock(page)
  await page.goto('/#databases')
  await page.getByRole('button', { name: '一键导出' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('明文数据库密码')
  await dialog.getByRole('button', { name: /导\s*出/ }).click()
  await expect(page.getByText('恢复包已保存')).toBeVisible()
  expect(control.downloads.map(item => item.path)).toEqual(['/api/v1/data-files/package/download'])
  await page.getByRole('button', { name: '一键上传' }).click()
  await expect(dialog).toContainText('重启服务端')
  await dialog.getByRole('button', { name: '选择恢复包' }).click()
  await expect(page.getByText('已取消上传')).toBeVisible()
  expect(control.packageUploads).toBeUndefined()
  control.packagePath = 'C:/test/RightData.zip'
  await page.getByRole('button', { name: '一键上传' }).click()
  await dialog.getByRole('button', { name: '选择恢复包' }).click()
  await expect(page.getByText('校验通过，请重启服务端完成恢复')).toBeVisible()
  expect(control.packageUploads).toEqual([control.packagePath])
  await expect(page.getByRole('button', { name: '一键上传' })).toBeDisabled()
})

test('ordinary database managers cannot export server credentials', async ({ page }) => {
  await installNativeMock(page, { menuIds: ['page:databases'], permissions: ['datasets.manage', 'datasets.download', 'datasets.password', 'system.manage'] })
  await page.goto('/#databases')
  await expect(page.getByRole('button', { name: '上传数据库' })).toBeVisible()
  await expect(page.getByRole('button', { name: /一键导出|一键上传|^密码$|^下载$/ })).toHaveCount(0)
})

test('管理员也只能维护本人创建的业务库，受引用的库禁止删除', async ({ page }) => {
  const c = await installNativeMock(page)
  const file = { id: 'mine', name: 'mine.duckdb', kind: 'business', ownerId: c.user.id, size: 8192, connections: [], createdAt: '2026-12-20' }
  const items = [file, { ...file, id: 'other', ownerId: 'someone' }, { ...file, id: 'system', kind: 'system' },
    { ...file, id: 'backup', kind: 'backup' }, { ...file, id: 'linked', connections: [{ id: 'c', name: '业务连接' }] }]
  c.requestHandlers = new Map([['/api/v1/data-files', () => ({ items })]])
  await page.goto('/#databases')
  const row = id => page.locator('tr[data-row-key="' + id + '"]')
  for (const id of ['other', 'system', 'backup']) {
    await expect(row(id)).toBeVisible()
    await expect(row(id).getByRole('button', { name: /删除数据库|释放空间/ })).toHaveCount(0)
  }
  await expect(row('linked').getByRole('button', { name: '删除数据库' })).toBeDisabled()
  await expect(row('linked').getByRole('button', { name: '释放空间' })).toBeEnabled()
  await expect(row('mine').getByRole('button', { name: '删除数据库' })).toBeEnabled()
  await expect(row('mine').getByRole('button', { name: '下载' })).toBeVisible()
})

test('普通创建人可回收空间并确认删除，取消保留原库', async ({ page }) => {
  const c = await installNativeMock(page, { menuIds: ['page:databases'], permissions: ['datasets.manage'] })
  const file = { id: 'mine', name: 'mine.duckdb', kind: 'business', ownerId: c.user.id, size: 8192, connections: [], createdAt: '2026-12-20' }
  let deleted = false
  const calls = []
  c.requestHandlers = new Map([
    ['/api/v1/data-files', () => ({ items: deleted ? [] : [file] })],
    ['/api/v1/data-files/mine/reclaim', q => {
      calls.push(q.method)
      const reclaimedBytes = file.size - 2048
      file.size = 2048
      return { reclaimedBytes }
    }],
    ['/api/v1/data-files/mine', q => { calls.push(q.method); deleted = true; return { deleted } }],
  ])
  await page.goto('/#databases')
  const row = page.locator('tr[data-row-key="mine"]')
  const release = row.getByRole('button', { name: '释放空间' })
  await release.click()
  await expect(page.getByText('已释放 6.0 KB')).toBeVisible()
  await expect(row).toContainText('2.0 KB')
  await release.click()
  await expect(page.getByText('本次未释放磁盘空间')).toBeVisible()
  const remove = row.getByRole('button', { name: '删除数据库' })
  await remove.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('mine.duckdb')
  await expect(dialog).toContainText('不可撤销')
  await dialog.getByRole('button', { name: /取\s*消/ }).click()
  await expect(dialog).toBeHidden()
  expect(calls).toEqual(['POST', 'POST'])
  await remove.click()
  await dialog.getByRole('button', { name: '永久删除' }).click()
  await expect(row).toHaveCount(0)
  expect(calls).toEqual(['POST', 'POST', 'DELETE'])
})

test('同名文件按标识确认，服务端拒绝时保留原行', async ({ page }) => {
  const c = await installNativeMock(page)
  const file = { name: 'same.duckdb', kind: 'business', ownerId: c.user.id, size: 4096, connections: [], createdAt: '2026-12-20' }
  c.requestHandlers = new Map([['/api/v1/data-files', () => ({ items: [{ ...file, id: 'original' }, { ...file, id: 'uploaded' }] })]])
  c.pathErrors = new Map([['/api/v1/data-files/uploaded', { status: 409, message: '数据库文件正在使用' }]])
  await page.goto('/#databases')
  const row = page.locator('tr[data-row-key="uploaded"]')
  await row.getByRole('button', { name: '删除数据库' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('文件标识 uploaded')
  await dialog.getByRole('button', { name: '永久删除' }).click()
  await expect(page.getByText('删除数据库失败')).toBeVisible()
  await expect(row.getByRole('button', { name: '删除数据库' })).toBeEnabled()
  await expect(page.locator('tr[data-row-key="original"]')).toBeVisible()
})
