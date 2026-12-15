import { test, expect } from './cdp-test.mjs'
import { installNativeMock } from './mock-native.mjs'

async function openHistory(page, kind = 'export', lookup = false) {
  if (!(await page.getByRole('dialog').isVisible())) await page.getByTestId(`${kind}-job-history`).click()
  if (lookup && !(await page.getByTestId(`${kind}-job-id`).isVisible())) await page.getByText('按任务编号查找', { exact: true }).click()
}

async function showCurrentJob(page, kind = 'backup') {
  await openHistory(page, kind)
  await page.getByTestId(`${kind}-job-refresh`).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
}

const scope = 'http://127.0.0.1:8003:test-user'
const storageKey = (kind, targetScope = scope) => `rightdata:job-history:v1:${encodeURIComponent(targetScope)}:${encodeURIComponent(kind)}`
const reference = (jobId, kind, label) => ({ jobId, kind, label, createdAt: '2026-10-23T02:00:00Z' })
const job = (id, kind, state, result) => ({
  id,
  kind,
  datasetId: 'rights-db',
  state,
  progress: { phase: state === 'succeeded' ? 'complete' : state, percent: state === 'succeeded' ? 100 : undefined },
  result,
  createdAt: '2026-10-23T02:00:00Z',
  updatedAt: '2026-10-23T02:00:01Z',
  expiresAt: '2026-10-24T02:00:00Z',
})

test('backup progress updates one bottom-right notification and stays dismissed', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('notice-backup', job('notice-backup', 'backup', 'running'))
  await page.goto('/#databases')
  await openHistory(page, 'backup', true)
  await page.getByLabel('备份任务 ID').fill('notice-backup')
  await page.getByTestId('backup-job-recover').click()
  const notice = page.locator('.ant-notification-notice')
  await expect(notice).toHaveCount(1)
  await expect(page.locator('.ant-notification-bottomRight').getByTestId('backup-job-status')).toHaveAttribute('data-state', 'running')
  await expect(page.locator('.app-content').getByTestId('backup-job-status')).toHaveCount(0)
  await page.getByRole('button', { name: '关闭任务提示', exact: true }).click()
  control.jobs.set('notice-backup', job('notice-backup', 'backup', 'succeeded', { name: '已完成.duckdb' }))
  await expect.poll(() => control.jobCompletions.filter(id => id === 'notice-backup').length).toBeGreaterThan(1)
  await expect(notice).toHaveCount(0)
})

test('export task reference survives reload and remains isolated by server address and user scope', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('export-test', job('export-test', 'export', 'succeeded', { name: '权益明细.ndjson', totalRows: 4 }))
  await page.addInitScript(({ foreignKey, foreignReference }) => {
    localStorage.setItem(foreignKey, JSON.stringify([foreignReference]))
  }, {
    foreignKey: storageKey('export', 'http://127.0.0.1:8004:test-user'),
    foreignReference: reference('foreign-export', 'export', '其他服务端导出'),
  })

  await page.goto('/#data')
  await page.getByRole('button', { name: /全量导出/ }).click()
  await expect(page.getByText('Excel 已保存', { exact: true })).toBeVisible()

  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey('export'))
  expect(stored).toHaveLength(1)
  expect(stored[0]).toEqual({
    jobId: 'export-test',
    kind: 'export',
    label: '权益明细',
    createdAt: expect.any(String),
  })
  expect(Object.keys(stored[0]).sort()).toEqual(['createdAt', 'jobId', 'kind', 'label'])

  control.requests.length = 0
  await page.reload()
  await expect(page.getByTestId('export-job-status')).toHaveCount(0)
  await openHistory(page)
  const history = page.getByTestId('export-job-recovery')
  await expect(history.getByRole('columnheader')).toHaveText(['数据集', '目标表', '提交时间', '导出状态', '导出行数'])
  await expect(history.locator('tr[data-row-key="export-test"]').getByRole('cell')).toHaveText(['权益业务库', '权益明细', /2026/, '已完成', '4'])
  await expect(page.getByTestId('export-job-status')).toHaveCount(0)
  await expect(page.getByRole('dialog').getByRole('combobox')).toHaveCount(0)
  expect(control.saves).toHaveLength(1)
  expect(control.requests.some((item) => item.path === '/api/v1/jobs/export-test')).toBe(true)
  expect(control.requests.some((item) => item.path === '/api/v1/jobs/foreign-export')).toBe(false)
})

test('expired export remains in recent tasks and cannot be downloaded', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('expired-export', job('expired-export', 'export', 'expired'))
  await page.addInitScript(({ key, value }) => {
    localStorage.setItem(key, JSON.stringify([value]))
  }, { key: storageKey('export'), value: reference('expired-export', 'export', '历史导出') })

  await page.goto('/#data')
  await openHistory(page)
  await expect(page.getByTestId('export-job-recovery').locator('tr[data-row-key="expired-export"]').getByRole('cell')).toHaveText(['权益业务库', '历史导出', /2026/, '已过期', '—'])
  await expect(page.getByRole('button', { name: /保存 Excel/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'NDJSON' })).toHaveCount(0)
  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey('export'))
  expect(stored.map((item) => item.jobId)).toContain('expired-export')
})

test('export history updates row counts without saving files or opening notices', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('export-done', job('export-done', 'export', 'succeeded', { totalRows: 0 }))
  control.jobs.set('export-running', { ...job('export-running', 'export', 'running'), progress: { percent: 45 } })
  control.jobs.set('export-failed', job('export-failed', 'export', 'failed'))
  await page.addInitScript(({ key, values }) => localStorage.setItem(key, JSON.stringify(values)), {
    key: storageKey('export'), values: ['done', 'running', 'failed'].map(id => reference(`export-${id}`, 'export', id)),
  })
  await page.goto('/#data')
  await openHistory(page)
  const table = page.getByTestId('export-job-recovery')
  const row = id => table.locator(`tr[data-row-key="export-${id}"]`)
  await expect(row('done').getByRole('cell')).toHaveText(['权益业务库', 'done', /2026/, '已完成', '0'])
  await expect(row('running').getByRole('cell')).toHaveText(['权益业务库', 'running', /2026/, '处理中 45%', '—'])
  await expect(row('failed').getByRole('cell')).toHaveText(['权益业务库', 'failed', /2026/, '失败', '—'])
  control.jobs.set('export-running', job('export-running', 'export', 'succeeded', JSON.stringify({ totalRows: 1234 })))
  await expect(row('running').getByRole('cell')).toHaveText(['权益业务库', 'running', /2026/, '已完成', '1,234'])
  await expect(page.getByTestId('export-job-status')).toHaveCount(0)
  expect(control.saves).toHaveLength(0)
})

for (const kind of ['import', 'export']) test(`${kind} history scrollbars appear only when the content overflows`, async ({ page }) => {
  const control = await installNativeMock(page)
  const route = kind === 'import' ? 'import' : 'data'
  const records = Array.from({ length: 20 }, (_, index) => reference(`${kind}-${index}`, kind, `数据表${index}`))
  for (const record of records) control.jobs.set(record.jobId, job(record.jobId, kind, 'succeeded', {}))
  await page.goto(`/#${route}`)
  await page.evaluate(({ key, values }) => localStorage.setItem(key, JSON.stringify(values)), { key: storageKey(kind), values: records.slice(0, 1) })
  await page.reload()
  await openHistory(page, kind)
  const modalBody = page.getByRole('dialog').locator('.ant-modal-body')
  const tableBody = page.getByTestId(`${kind}-job-recovery`).locator('.ant-table-body')
  await expect(tableBody.getByText('已完成', { exact: true })).toBeVisible()
  for (const zoom of [1, 1.25, 1.5]) {
    await page.evaluate(zoom => { document.body.style.zoom = String(zoom) }, zoom)
    await expect.poll(() => modalBody.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0)
    await expect.poll(() => tableBody.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0)
  }
  await page.evaluate(() => { document.body.style.zoom = '1' })
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await page.evaluate(({ key, values }) => localStorage.setItem(key, JSON.stringify(values)), { key: storageKey(kind), values: records })
  await page.setViewportSize({ width: 540, height: 420 })
  await page.reload()
  await openHistory(page, kind)
  await expect.poll(() => tableBody.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0)
  await expect.poll(() => tableBody.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0)
  await expect.poll(() => modalBody.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0)
})

test('manual forbidden task clears the shown result and reports a short error', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('owned-backup', job('owned-backup', 'backup', 'succeeded', { name: '已有结果.duckdb', totalRows: 1 }))
  control.jobErrors.set('forbidden-backup', { status: 403, code: 'forbidden', message: '不能查看其他用户的任务' })
  await page.addInitScript(({ key, value }) => {
    localStorage.setItem(key, JSON.stringify([value]))
  }, { key: storageKey('backup'), value: reference('owned-backup', 'backup', '已有结果') })

  await page.goto('/#databases')
  await showCurrentJob(page)
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'succeeded')
  await openHistory(page, 'backup', true)
  await page.getByLabel('备份任务 ID').fill('forbidden-backup')
  await page.getByTestId('backup-job-recover').click()
  await expect(page.getByText('无权读取该任务')).toBeVisible()
  await expect(page.getByRole('button', { name: /保存 Excel/ })).toHaveCount(0)
  await expect(page.getByText('owned-backup')).toHaveCount(0)
})

test('a slower previous recovery cannot overwrite a newer selected task', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('slow-backup', job('slow-backup', 'backup', 'succeeded', { name: '旧任务.duckdb' }))
  control.jobs.set('fast-backup', job('fast-backup', 'backup', 'succeeded', { name: '新任务.duckdb' }))
  let releaseSlow
  control.jobGates.set('slow-backup', new Promise((resolve) => { releaseSlow = resolve }))
  control.jobDelays.set('fast-backup', 20)
  await page.addInitScript(({ key, values }) => {
    localStorage.setItem(key, JSON.stringify(values))
  }, { key: storageKey('backup'), values: [reference('slow-backup', 'backup', '旧任务'), reference('fast-backup', 'backup', '新任务')] })

  await page.goto('/#databases')
  await expect.poll(() => control.requests.some((item) => item.path === '/api/v1/jobs/slow-backup')).toBe(true)
  await openHistory(page, 'backup')
  await page.getByLabel('备份最近任务').click()
  await page.locator('.ant-select-item-option').filter({ hasText: '新任务' }).click()
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'fast-backup')
  expect(control.requests.some((item) => item.path === '/api/v1/jobs/fast-backup')).toBe(true)
  await expect.poll(() => control.jobCompletions).toContain('fast-backup')
  releaseSlow()
  await expect.poll(() => control.jobCompletions).toContain('slow-backup')
  await expect.poll(() => page.evaluate(() => window.__rightdataTestResponses)).toContain('slow-backup')
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'fast-backup')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'succeeded')
})

test('an in-flight poll from the old task cannot overwrite a new manual selection', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('polling-backup', job('polling-backup', 'backup', 'running'))
  control.jobs.set('replacement-backup', job('replacement-backup', 'backup', 'succeeded', { name: '替换任务.duckdb' }))

  await page.goto('/#databases')
  await openHistory(page, 'backup', true)
  await page.getByLabel('备份任务 ID').fill('polling-backup')
  await page.getByTestId('backup-job-recover').click()
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'polling-backup')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'running')

  const previousRequests = control.requests.filter((item) => item.path === '/api/v1/jobs/polling-backup').length
  const previousCompletions = control.jobCompletions.filter(id => id === 'polling-backup').length
  const previousResponses = await page.evaluate(() => window.__rightdataTestResponses.filter(id => id === 'polling-backup').length)
  let releasePoll
  control.jobGates.set('polling-backup', new Promise(resolve => { releasePoll = resolve }))
  control.jobs.set('polling-backup', job('polling-backup', 'backup', 'succeeded', { name: '旧轮询.duckdb' }))
  try {
    await expect.poll(() => control.requests.filter((item) => item.path === '/api/v1/jobs/polling-backup').length).toBeGreaterThan(previousRequests)
    await openHistory(page, 'backup', true)
    await page.getByLabel('备份任务 ID').fill('replacement-backup')
    await page.getByTestId('backup-job-recover').click()
    await expect(page.getByTestId('backup-job-status')).toHaveCount(1)
    await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'replacement-backup')
  } finally { releasePoll() }
  await expect.poll(() => control.jobCompletions.filter(id => id === 'polling-backup').length).toBeGreaterThan(previousCompletions)
  await expect.poll(() => page.evaluate(() => window.__rightdataTestResponses.filter(id => id === 'polling-backup').length)).toBeGreaterThan(previousResponses)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'replacement-backup')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'succeeded')
})

test('import history displays saved task status without selecting each record', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('import-history', job('import-history', 'import', 'succeeded', {
    insertedRows: 2,
    updatedRows: 1,
    skippedRows: 3,
  }))
  await page.addInitScript(({ key, value }) => {
    localStorage.setItem(key, JSON.stringify([value]))
  }, { key: storageKey('import'), value: reference('import-history', 'import', '权益明细') })

  await page.goto('/#import')
  await expect(page.getByTestId('import-job-status')).toHaveCount(0)
  await openHistory(page, 'import')
  const history = page.getByTestId('import-job-recovery')
  await expect(history.getByRole('columnheader')).toHaveText(['数据集', '目标表', '提交时间', '导入状态', '新增行数', '更新行数', '跳过行数'])
  await expect(history.getByRole('cell', { name: '权益明细', exact: true })).toBeVisible()
  await expect(page.getByRole('dialog').getByRole('combobox')).toHaveCount(0)
  await expect(page.getByRole('dialog').getByText('按任务编号查找')).toHaveCount(0)
  await expect(history.getByRole('row').filter({ hasText: '权益明细' })).toContainText('已完成')
  await expect(history.locator('tr[data-row-key="import-history"]').getByRole('cell')).toHaveText(['权益业务库', '权益明细', /2026/, '已完成', '2', '1', '3'])
  await expect(history.getByRole('button', { name: '查看进度' })).toHaveCount(0)
  await expect(page.getByTestId('import-job-status')).toHaveCount(0)
})

test('import history loads every status, polls running tasks and stops when closed', async ({ page }) => {
  const control = await installNativeMock(page)
  control.datasets = [{ id: 'rights-db', name: '权益业务库' }, { id: 'reporting-db', name: '报表业务库' }]
  const cases = [
    ['done', 'succeeded', '已完成'],
    ['running', 'running', '处理中 35%'],
    ['waiting', 'queued', '等待处理'],
    ['failed', 'failed', '失败'],
    ['canceled', 'canceled', '已取消'],
    ['expired', 'expired', '已过期'],
  ]
  for (const [id, state] of cases) control.jobs.set(id, { ...job(id, 'import', state), progress: { percent: 35 }, error: state === 'failed' ? '导入字段不匹配' : undefined })
  control.jobs.set('done', job('done', 'import', 'succeeded', JSON.stringify({ insertedRows: 1234 })))
  control.jobs.set('running', { ...control.jobs.get('running'), datasetId: 'reporting-db' })
  control.jobErrors.set('missing', { status: 404, code: 'job_not_found' })
  control.jobErrors.set('forbidden', { status: 403, code: 'forbidden' })
  control.jobErrors.set('unavailable', { status: 503, message: '连接暂不可用' })
  await page.addInitScript(({ key, values }) => localStorage.setItem(key, JSON.stringify(values)), {
    key: storageKey('import'),
    values: [...cases.map(([id]) => reference(id, 'import', id)), ...['missing', 'forbidden', 'unavailable'].map(id => reference(id, 'import', id))],
  })

  await page.goto('/#import')
  await openHistory(page, 'import')
  const history = page.getByTestId('import-job-recovery')
  const row = id => history.locator(`tr[data-row-key="${id}"]`)
  for (const [id, , text] of cases) await expect(row(id)).toContainText(text)
  await expect(row('done').getByRole('cell')).toHaveText(['权益业务库', 'done', /2026/, '已完成', '1,234', '0', '0'])
  await expect(row('running').getByRole('cell')).toHaveText(['报表业务库', 'running', /2026/, '处理中 35%', '—', '—', '—'])
  await expect(row('failed').getByRole('cell')).toHaveText(['权益业务库', 'failed', /2026/, '失败', '—', '—', '—'])
  await expect(row('missing')).toContainText('任务不存在')
  await expect(row('forbidden')).toContainText('无权读取')
  await expect(row('unavailable')).toContainText('读取失败')
  await row('failed').getByText('失败', { exact: true }).hover()
  await expect(page.getByRole('tooltip')).toHaveText('导入字段不匹配')

  control.jobs.set('running', { ...job('running', 'import', 'succeeded', { insertedRows: 5, updatedRows: 2, skippedRows: 1 }), datasetId: 'reporting-db' })
  await expect(row('running')).toContainText('已完成')
  await expect(row('running').getByRole('cell')).toHaveText(['报表业务库', 'running', /2026/, '已完成', '5', '2', '1'])
  await expect(page.getByTestId('import-job-status')).toHaveCount(0)
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.waitForTimeout(200)
  const requestsAfterClose = control.requests.filter(item => item.path?.startsWith('/api/v1/jobs/')).length
  await page.waitForTimeout(2300)
  expect(control.requests.filter(item => item.path?.startsWith('/api/v1/jobs/')).length).toBe(requestsAfterClose)

  control.jobs.set('waiting', job('waiting', 'import', 'succeeded'))
  control.jobErrors.delete('unavailable')
  control.jobs.set('unavailable', job('unavailable', 'import', 'succeeded'))
  await openHistory(page, 'import')
  await expect(row('waiting')).toContainText('已完成')
  await expect(row('unavailable')).toContainText('已完成')
})

test('backup submission stores a limited reference and restores it after reload', async ({ page }) => {
  const control = await installNativeMock(page)
  control.jobs.set('backup-test', job('backup-test', 'backup', 'succeeded', { name: 'rights-backup.duckdb' }))

  await page.goto('/#databases')
  await page.locator('.rd-database-table').getByRole('button', { name: /备份$/ }).click()
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'backup-test')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'succeeded')

  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey('backup'))
  expect(stored).toEqual([{
    jobId: 'backup-test',
    kind: 'backup',
    label: 'rights.duckdb',
    createdAt: expect.any(String),
  }])

  await page.reload()
  await expect(page.getByTestId('backup-job-status')).toHaveCount(0)
  await showCurrentJob(page, 'backup')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-job-id', 'backup-test')
  await expect(page.getByTestId('backup-job-status')).toHaveAttribute('data-state', 'succeeded')
})
