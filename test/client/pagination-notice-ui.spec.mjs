import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs'
import { installNativeMock } from './mock-native.mjs'

test('single-page lists and reports omit pagination; filtering a multi-page list releases its footer', async ({ page }) => {
  const control = await installNativeMock(page)
  const activePage = page.locator('.app-content .keep-alive-page:not([hidden])')
  for (const route of ['users', 'databases', 'reports', 'resource:daily-menu', 'resource:board-menu']) {
    await page.goto(`/#${route}`)
    await expect(activePage.locator('.ant-table-row').first()).toBeVisible()
    await expect(activePage.locator('.ant-pagination')).toHaveCount(0)
  }
  control.users = Array.from({ length: 16 }, (_, index) => ({ id: `user-${index}`, username: `account-${index}`, disabled: false, permissions: [] }))
  await page.goto('/#users')
  await page.reload()
  const pager = activePage.locator('.ant-table-pagination')
  await expect(pager).toBeVisible()
  await expect(pager).toHaveCSS('padding-inline-end', '10px')
  await pager.getByTitle('2', { exact: true }).click()
  await expect(page.getByRole('cell', { name: 'account-15', exact: true })).toBeVisible()
  await page.getByLabel('查找用户').fill('account-15')
  await expect(pager).toHaveCount(0)
  await expect(page.getByRole('cell', { name: 'account-15', exact: true })).toBeVisible()
  await expect.poll(() => activePage.locator('.workspace-table').evaluate(region => {
    const body = region.querySelector('.ant-table-body')
    return Math.abs(region.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom)
  })).toBeLessThanOrEqual(4)
})

test('query footer appears only above one page and requests the selected page', async ({ page }) => {
  const control = await installNativeMock(page)
  await page.goto('/#data')
  for (const total of [0, 1, 50, 51]) {
    control.queryTotal = total
    await page.getByRole('button', { name: /查询$/ }).click()
    await expect(page.locator('.rd-result-summary')).toContainText(`共 ${total} 条`)
    await expect(page.locator('.rd-result-footer')).toHaveCount(total > 50 ? 1 : 0)
  }
  await expect(page.locator('.rd-result-footer')).toHaveCSS('padding-inline-end', '10px')
  await page.locator('.rd-result-footer').getByTitle('2', { exact: true }).click()
  await expect.poll(() => control.requests.filter(item => item.path?.endsWith('/query')).at(-1)?.body.offset).toBe(50)
  await expect(page.locator('.rd-result-footer')).toContainText('第 2 页')
})

test('job notices float without changing table layout, fit mobile and expire after completion', async ({ page }, testInfo) => {
  const control = await installNativeMock(page)
  await page.clock.install()
  const exportJob = { id: 'export-test', kind: 'export', datasetId: 'rights-db', state: 'succeeded', progress: { percent: 100 }, result: { totalRows: 4 }, createdAt: '2026-10-24T00:00:00Z' }
  control.jobs.set(exportJob.id, exportJob)
  await page.goto('/#data')
  await page.getByRole('button', { name: /查询$/ }).click()
  await expect(page.locator('.rd-result-summary')).toContainText('共 4 条')
  const before = await page.locator('.rd-result-panel').boundingBox()
  await page.getByRole('button', { name: /全量导出/ }).click()
  const notice = page.locator('.ant-notification-notice')
  await expect(notice.getByText('正在导出 Excel', { exact: true })).toBeVisible()
  await page.clock.fastForward(1600)
  await expect(notice.getByText('Excel 已保存', { exact: true })).toBeVisible()
  expect(await page.locator('.rd-result-panel').boundingBox()).toEqual(before)
  await expect(page.locator('.app-content .rd-job-strip')).toHaveCount(0)
  await expect(page.locator('.ant-notification')).toHaveCSS('position', 'fixed')
  await page.mouse.move(0, 0)
  await page.screenshot({ path: testInfo.outputPath('export-notice-desktop.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  const box = await notice.boundingBox()
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  expect(await notice.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('export-notice-mobile.png'), animations: 'disabled' })
  await page.mouse.move(0, 0)
  await page.locator(':focus').evaluateAll(elements => elements.forEach(element => element.blur()))
  await page.clock.fastForward(13000)
  await expect(notice).toHaveCount(0)
  await page.getByTestId('export-job-history').click()
  await expect(page.getByTestId('export-job-recovery').getByText('已完成', { exact: true })).toBeVisible()
  await expect(notice).toHaveCount(0)
  expect(control.saves).toHaveLength(1)
})
