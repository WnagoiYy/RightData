import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs'
import { installNativeMock } from './mock-native.mjs'

for (const report of [false, true]) {
  test(`${report ? '报表' : '数据查询'}一键导出 Excel，通知反馈且不重复保存`, async ({ page }, testInfo) => {
    const control = await installNativeMock(page, { permissions: ['data.read', 'data.export', 'resources.read'] })
    control.user.menuIds = report ? ['menu:daily-menu'] : ['page:data']
    if (report) Object.assign(control.configs.get('daily-report').body, { source: { datasetId: 'rights-db', table: '权益明细' }, fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true }], canDownload: true })
    control.jobs.set('export-test', { id: 'export-test', kind: 'export', datasetId: 'rights-db', state: 'succeeded', progress: { percent: 100 }, createdAt: '2026-10-24T00:00:00Z' })
    await page.goto(report ? '/#resource:daily-menu' : '/#data')
    const button = page.getByRole('button', { name: report ? /^导出$/ : /全量导出$/ })
    await button.click()
    await expect.poll(() => control.saves.length).toBe(1)
    expect(control.saves[0].suggestedName).toMatch(/\.xlsx$/)
    expect(control.saves[0].bytes.slice(0, 4)).toEqual([80, 75, 3, 4])
    await expect.poll(() => control.exportEvents.length).toBe(1)
    expect(control.exportEvents[0]).toEqual({ jobId: 'export-test', outcome: 'success' })
    await expect(page.locator('.ant-notification-notice').getByText('Excel 已保存', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /下载 Excel|保存 Excel|NDJSON|CSV/ })).toHaveCount(0)
    await expect(page.locator('.app-content .ant-notification-notice')).toHaveCount(0)
    await expect(page.locator('.app-content').getByText('已完成', { exact: true })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath(`${report ? 'report' : 'data'}-export.png`) })
    await page.waitForTimeout(1600)
    expect(control.saves).toHaveLength(1)
    control.exportSaveError = { code: 'canceled', message: '已取消保存' }
    await button.click()
    await expect.poll(() => control.exportEvents.length).toBe(2)
    expect(control.exportEvents[1].outcome).toBe('canceled')
    await expect(page.locator('.ant-notification-notice-info').getByText('已取消保存', { exact: true })).toBeVisible()
    await expect(page.locator('.app-content').getByText('已取消保存', { exact: true })).toHaveCount(0)
    expect(control.saves).toHaveLength(1)
    control.exportSaveError = undefined
    control.exportReadError = { code: 'artifact_corrupt', message: '导出文件损坏' }
    await button.click()
    await expect.poll(() => control.exportEvents.length).toBe(3)
    expect(control.exportEvents[2].outcome).toBe('failed')
    await expect(page.locator('.ant-notification-notice-error')).toContainText('导出文件损坏')
    await expect(page.locator('.app-content').getByText('导出文件损坏')).toHaveCount(0)
    expect(control.downloads).toHaveLength(0)
  })
}
