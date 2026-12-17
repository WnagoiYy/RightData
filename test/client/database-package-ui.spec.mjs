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
