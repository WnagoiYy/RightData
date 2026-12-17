import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs'
import { installNativeMock } from './mock-native.mjs'

test('数据权限默认关闭，保存关联规则和用户字段免过滤值', async ({ page }) => {
  const control = await installNativeMock(page)
  control.requestHandlers = new Map([['/api/v1/report-profile-options', ({ query }) => ({
    values: query.field === 'company' ? ['贵州权益移动团队', '贵阳团队'] : ['运营部'],
  })]])
  await page.goto('/#reports')
  await page.getByRole('button', { name: '新增报表', exact: true }).click()
  const editor = page.getByRole('region', { name: '报表编辑' })
  await editor.getByLabel('报表名称', { exact: true }).fill('权限报表')
  await editor.getByLabel('数据库连接', { exact: true }).click()
  await page.getByText('权益业务库', { exact: true }).click()
  await editor.getByLabel('数据表', { exact: true }).click()
  await page.locator('.ant-select-item-option-content').filter({ hasText: '权益明细' }).click()
  await expect(editor.getByLabel('报表名称', { exact: true })).toHaveValue('权限报表')
  await editor.getByLabel('编号系列').click()
  await page.locator('.ant-select-item-option-content').filter({ hasText: 'R · 通用报表' }).click()
  await editor.getByRole('tab', { name: '其他设置' }).click()
  const toggle = editor.getByRole('switch', { name: '启用数据权限' })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await editor.getByLabel('报表字段 1', { exact: true }).click()
  await page.locator('.ant-select-item-option-content').getByText('地市', { exact: true }).click()
  await editor.getByRole('button', { name: '添加规则' }).click()
  await editor.getByLabel('报表字段 2', { exact: true }).click()
  await page.locator('.ant-select-item-option-content:visible').getByText('编号', { exact: true }).click()
  await editor.getByLabel('用户字段 2', { exact: true }).click()
  await page.locator('.ant-select-item-option-content').getByText('部门', { exact: true }).click()
  await editor.getByText('任一满足').click()
  await editor.getByRole('button', { name: '添加免过滤条件' }).click()
  const input = editor.getByLabel('免过滤固定值 1')
  await input.click()
  await page.locator('.ant-select-item-option-content:visible').filter({ hasText: '贵阳团队' }).click()
  await input.press('Escape')
  await editor.getByLabel('免过滤用户字段 1').click()
  await page.locator('.ant-select-item-option-content:visible').getByText('部门', { exact: true }).click()
  await input.click()
  await expect(page.locator('.ant-select-item-option-content:visible').filter({ hasText: '运营部' })).toBeVisible()
  await expect(editor.getByText('贵阳团队', { exact: true })).toHaveCount(0)
  await input.press('Escape')
  await editor.getByLabel('免过滤用户字段 1').click()
  await page.locator('.ant-select-item-option-content:visible').getByText('公司', { exact: true }).click()
  await input.fill('移动')
  await page.locator('.ant-select-item-option-content:visible').filter({ hasText: '贵州权益移动团队' }).click()
  await input.fill('新团队')
  await input.press('Enter')
  await input.press('Escape')
  await expect(editor.getByRole('tab', { name: /排序与过滤|数据权限/ })).toHaveCount(0)
  await editor.getByRole('button', { name: '添加条件', exact: true }).click()
  await editor.getByLabel('过滤值', { exact: true }).fill('1')
  const settings = editor.locator('.rd-report-other')
  const columns = () => settings.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length)
  await expect.poll(columns).toBe(2)
  await settings.screenshot({ path: 'test/results/report-other-settings.png' })
  await page.setViewportSize({ width: 900, height: 720 })
  await expect.poll(columns).toBe(1)
  expect(await settings.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await editor.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => [...control.configs.values()].find(c => c.name === '权限报表')?.body.dataPermission).toEqual({
    enabled: true, logic: 'or', rules: [{ field: '地市', userField: 'company' }, { field: '编号', userField: 'department' }],
    exemptions: [{ userField: 'company', values: ['贵州权益移动团队', '新团队'] }],
  })
})

test('新增自动带入用户资料，提交时由服务端写入关联字段', async ({ page }) => {
  const control = await installNativeMock(page)
  control.boundValues = { 公司: '贵州多彩新媒体股份有限公司' }
  control.configs.get('daily-report').body = {
    enabled: true, definitionIds: [], source: { datasetId: 'rights-db', table: '权益明细' }, canAdd: true,
    dataPermission: { enabled: true, rules: [{ field: '公司', userField: 'company' }] },
    fields: ['公司', '地市'].map(fieldName => ({ fieldName, labelName: fieldName, dataType: 'VARCHAR', isShow: true, canAdd: true, searchType: '无' })),
  }
  await page.goto('/#resource:daily-menu')
  await page.getByRole('button', { name: '新增记录' }).click()
  const modal = page.getByRole('dialog', { name: '新增记录' })
  await expect(modal.locator('input[readonly]')).toHaveValue(control.boundValues.公司)
  await modal.locator('input:not([readonly])').fill('贵阳')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => control.requests.find(r => r.path?.endsWith('records:mutate'))?.body.operations[0].values).toEqual({ 地市: '贵阳' })
})
