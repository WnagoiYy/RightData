import { test, expect } from '../../client/node_modules/@playwright/test/index.mjs'
import { installNativeMock } from './mock-native.mjs'
import XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'

for (const report of [false, true]) {
  test(`${report ? '报表' : '数据查询'}一键导出 Excel，通知反馈且不重复保存`, async ({ page }, testInfo) => {
    const control = await installNativeMock(page, { menuIds: ['page:overview','page:data'], permissions: ['data.read', 'data.export', 'resources.read'] })
    control.user.menuIds = report ? ['menu:daily-menu'] : ['page:data']
    if (report) Object.assign(control.configs.get('daily-report').body, { source: { datasetId: 'rights-db', table: '权益明细' }, fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true }], canDownload: true })
    control.jobs.set('export-test', { id: 'export-test', kind: 'export', datasetId: 'rights-db', state: 'succeeded', progress: { percent: 100 }, createdAt: '2026-10-24T00:00:00Z' })
    await page.goto(report ? '/#resource:daily-menu' : '/#data')
    const button = page.getByRole('button', { name: report ? /^导出$/ : /全量导出$/ })
    await button.click()
    await expect.poll(() => control.saves.length).toBe(1)
    expect(control.saves[0].suggestedName).toMatch(/\.xlsx$/)
    expect(control.saves[0].bytes.slice(0, 4)).toEqual([80, 75, 3, 4])
    const exported = XLSX.read(Uint8Array.from(control.saves[0].bytes), { type: 'array' })
    expect(exported.SheetNames[0]).toBe('数据安全')
    const exportId = exported.Sheets['数据安全'].B10.v
    expect(exportId).toMatch(/^RD-[a-f0-9-]{36}$/)
    await expect.poll(() => control.exportEvents.filter(e => e.jobId === exportId)).toEqual([{jobId:exportId,outcome:'success'}])
    await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length).toBe(1)
    expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[0]).toEqual({ jobId: 'export-test', outcome: 'success' })
    await expect(page.locator('.ant-notification-notice').getByText('Excel 已保存', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /下载 Excel|保存 Excel|NDJSON|CSV/ })).toHaveCount(0)
    await expect(page.locator('.app-content .ant-notification-notice')).toHaveCount(0)
    await expect(page.locator('.app-content').getByText('已完成', { exact: true })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath(`${report ? 'report' : 'data'}-export.png`) })
    await page.waitForTimeout(1600)
    expect(control.saves).toHaveLength(1)
    control.exportSaveError = { code: 'canceled', message: '已取消保存' }
    await button.click()
    await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length).toBe(2)
    expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[1].outcome).toBe('canceled')
    await expect(page.locator('.ant-notification-notice-info').getByText('已取消保存', { exact: true })).toBeVisible()
    await expect(page.locator('.app-content').getByText('已取消保存', { exact: true })).toHaveCount(0)
    expect(control.saves).toHaveLength(1)
    control.exportSaveError = undefined
    control.exportReadError = { code: 'artifact_corrupt', message: '导出文件损坏' }
    await button.click()
    await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length).toBe(3)
    expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[2].outcome).toBe('failed')
    await expect(page.locator('.ant-notification-notice-error')).toContainText('导出文件损坏')
    await expect(page.locator('.app-content').getByText('导出文件损坏')).toHaveCount(0)
    expect(control.downloads).toHaveLength(0)
  })
}

test('大文件转换期间界面仍可绘制，转换后关闭线程，校验失败不保存', async ({ page }) => {
  const control = await installNativeMock(page, { menuIds: ['page:overview','page:data'], permissions: ['data.read', 'data.export'] })
  control.user.menuIds = ['page:data']
  control.jobs.set('export-test', { id: 'export-test', kind: 'export', datasetId: 'rights-db', state: 'succeeded', progress: { percent: 100 } })
  await page.addInitScript(() => {
    const signal = window.__excelTest = { started: 0, stopped: 0, completed: 0, frames: 0, downloads: 0 }
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options)
        this.excel = options?.name === 'rightdata-excel'
        if (!this.excel) return
        signal.started++
        this.addEventListener('message', ({ data }) => {
          if (data.ready) {
            this.active = true
            const tick = () => { if (this.active) { signal.frames++; requestAnimationFrame(tick) } }
            requestAnimationFrame(tick)
          } else {
            this.active = false
            if (data.bytes instanceof Uint8Array) signal.completed++
          }
        })
      }
      terminate() {
        this.active = false
        if (this.excel) signal.stopped++
        super.terminate()
      }
    }
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== 'api_download_read') return invoke(command, args)
      const lines = [JSON.stringify({ type: 'schema', fields: [
        { name: '编号', dataType: 'BIGINT' }, { name: '数量', dataType: 'INTEGER' }, { name: '说明', dataType: 'VARCHAR' },
      ] })]
      for (let i = 0; i < 16; i++) {
        const rows = Array.from({ length: 1000 }, (_, j) => ['9007199254740993', String(i * 1000 + j), '导出校验与界面绘制'])
        lines.push(JSON.stringify({ type: 'chunk', sequence: i, rows }))
      }
      const prefix = lines.join('\n') + '\n'
      const encoder = new TextEncoder()
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(prefix))
      const sha256 = signal.downloads++ === 1 ? 'invalid' : Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
      return encoder.encode(prefix + JSON.stringify({ type: 'complete', complete: true, totalRows: 16000, sha256 })).buffer
    }
  })
  await page.goto('/#data')
  const button = page.getByRole('button', { name: /全量导出$/ })
  await button.click()
  await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length, { timeout: 60000 }).toBe(1)
  expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[0].outcome).toBe('success')
  expect(control.saves).toHaveLength(1)
  const stats = await page.evaluate(() => window.__excelTest)
  expect(stats).toMatchObject({ started: 1, stopped: 1, completed: 1, downloads: 1 })
  expect(stats.frames).toBeGreaterThan(0)
  const workbook = XLSX.read(Uint8Array.from(control.saves[0].bytes), { type: 'array', raw: true })
  const sheet = workbook.Sheets[workbook.SheetNames[1]]
  expect(sheet.A2.v).toBe('9007199254740993')
  expect(sheet.B16001.v).toBe(15999)
  expect(sheet['!autofilter'].ref).toBe('A1:C16001')
  await button.click()
  await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length).toBe(2)
  expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[1].outcome).toBe('failed')
  expect(control.saves).toHaveLength(1)
  await expect(page.locator('.ant-notification-notice-error')).toContainText('完整性校验失败')
  expect(await page.evaluate(() => window.__excelTest)).toMatchObject({ started: 2, stopped: 2, completed: 1, downloads: 2 })
  await page.evaluate(() => { window.Worker = class { constructor() { throw new Error('no module worker') } } })
  await button.click()
  await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length, { timeout: 60000 }).toBe(3)
  expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[2].outcome).toBe('success')
  expect(control.saves).toHaveLength(2)
  expect(await page.evaluate(() => window.__excelTest.downloads)).toBe(3)
})

for (const report of [false, true]) {
  test(`${report ? '报表' : '数据查询'}导出只在首次状态请求等待服务器通知`, async ({ page }) => {
    const control = await installNativeMock(page, { menuIds: ['page:overview','page:data'], permissions: ['data.read', 'data.export', 'resources.read'] })
    control.user.menuIds = report ? ['menu:daily-menu'] : ['page:data']
    if (report) Object.assign(control.configs.get('daily-report').body, {
      source: { datasetId: 'rights-db', table: '权益明细' },
      fields: [{ fieldName: '编号', labelName: '编号', dataType: 'BIGINT', isShow: true }], canDownload: true,
    })
    const submit = report ? '/api/v1/resources/daily-report/export-jobs' : '/api/v1/export-jobs'
    const polls = []
    const receipt = { jobId: 'export-test', state: 'queued', canWait: true }
    let start = 0
    control.requestHandlers = new Map([
      [submit, async () => { start = performance.now(); return receipt }],
      ['/api/v1/jobs/export-test', async input => {
        polls.push({ query: input.query, elapsed: Math.round(performance.now() - start) })
        return { id: 'export-test', kind: 'export', state: polls.length === 1 ? 'running' : 'succeeded', progress: {} }
      }],
    ])
    await page.goto(report ? '/#resource:daily-menu' : '/#data')
    const exportButton = page.getByRole('button', { name: report ? /^导出$/ : /全量导出$/ })
    await exportButton.click()
    await expect.poll(() => control.saves.length).toBe(1)
    await expect.poll(() => control.exportEvents.filter(e => !e.jobId.startsWith('RD-')).length).toBe(1)
    expect(polls).toHaveLength(2)
    expect(polls[0].query?.waitMs).toBe(report ? '1000' : '1400')
    expect(polls[1].query?.waitMs).toBeUndefined()
    expect(polls[1].elapsed - polls[0].elapsed).toBeGreaterThanOrEqual(report ? 950 : 1350)
    expect(control.requests.filter(call => call.path === submit)).toHaveLength(1)
    expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))).toEqual([{ jobId: 'export-test', outcome: 'success' }])
    console.log(JSON.stringify({ report, firstPollMs: polls[0].elapsed, secondPollMs: polls[1].elapsed }))
  })
}

test('批量导出按用户保存筛选，只合并勾选且允许下载的报表', async ({page}) => {
  const control = await installNativeMock(page)
  const names = ['订单/汇总','订单:汇总','未选择','不可下载']
  for (const [index,name] of names.entries()) {
    const id = 'batch-' + index
    const fields = Array.from({length:5}, (_, i) => ({fieldName:'city'+i,labelName:'地市'+i,dataType:'VARCHAR',searchType:'文本精确匹配',isShow:true}))
    control.configs.set(id,{id,name,kind:'report',version:2,body:{source:{datasetId:'rights-db',table:'orders'},canSearch:true,canDownload:index!==3,fields}})
    control.configs.set('menu-'+id,{id:'menu-'+id,name,kind:'menu',body:{resourceId:id,resourceKind:'report',enabled:true}})
  }
  control.jobs.set('export-test',{id:'export-test',state:'succeeded',progress:{}})
  await page.goto('/#overview')
  const open = page.getByRole('button',{name:'批量导出',exact:true})
  await open.click()
  const modal = page.getByRole('dialog',{name:'批量导出'})
  const choice = i => modal.getByRole('checkbox',{name:names[i],exact:true})
  await expect(choice(3)).toBeDisabled()
  await expect(modal.getByRole('button',{name:'确认导出'})).toBeDisabled()
  const limit = modal.getByRole('spinbutton')
  await expect(limit).toHaveValue('100000')
  await limit.fill('123')
  await choice(0).check()
  await choice(1).check()
  const first = modal.getByRole('row').filter({hasText:names[0]})
  const city = first.getByLabel('地市0')
  await city.fill('贵阳')
  expect(await first.locator('.batch-filters').evaluate(el=>el.scrollWidth>el.clientWidth && el.clientHeight<70)).toBe(true)
  await modal.getByRole('button',{name:'取消'}).click()
  await page.reload()
  await open.click()
  await expect(choice(0)).toBeChecked()
  await expect(city).toHaveValue('贵阳')
  await expect(limit).toHaveValue('123')
  await modal.getByRole('button',{name:'确认导出'}).click()
  await expect.poll(()=>control.saves.length,{timeout:25000}).toBe(1)
  const requests = control.requests.filter(r=>r.path?.endsWith('/export-jobs'))
  expect(requests.map(r=>r.path)).toEqual(['/api/v1/resources/batch-0/export-jobs','/api/v1/resources/batch-1/export-jobs'])
  expect(requests[0].body).toMatchObject({maxRows:123,version:2,filters:[{field:'city0',op:'eq',value:'贵阳'}]})
  expect(requests[1].body.filters).toEqual([])
  const book = XLSX.read(Uint8Array.from(control.saves[0].bytes),{type:'array'})
  expect(book.SheetNames).toEqual(['数据安全','订单_汇总','订单_汇总_2'])
  for (const name of book.SheetNames.slice(1)) expect(XLSX.utils.sheet_to_json(book.Sheets[name])).toHaveLength(control.rows.length)
  control.user.id = 'another-user'
  await page.reload()
  await open.click()
  await expect(choice(0)).not.toBeChecked()
  await expect(city).toHaveValue('')
  await expect(limit).toHaveValue('100000')
})

test('批量导出混合报表，失败不保存残缺文件，取消保存不重复下载', async ({page}) => {
  const control = await installNativeMock(page)
  control.configs.get('daily-report').body.parameters = [{key:'region',label:'地区',type:'text'}]
  control.configs.set('direct',{id:'direct',name:'明细',kind:'report',version:1,body:{source:{datasetId:'rights-db',table:'demo'},canDownload:true,fields:[]}})
  control.configs.set('direct-menu',{id:'direct-menu',kind:'menu',name:'明细',body:{resourceId:'direct',resourceKind:'report',enabled:true}})
  control.jobs.set('export-test',{id:'export-test',state:'succeeded',progress:{}})
  await page.setViewportSize({width:760,height:580})
  await page.goto('/#overview')
  const open = page.getByRole('button',{name:'批量导出',exact:true})
  await open.click()
  const modal = page.getByRole('dialog',{name:'批量导出'})
  const submit = modal.getByRole('button',{name:'确认导出'})
  await expect(submit).toBeInViewport()
  await modal.getByRole('checkbox',{name:'权益日常明细'}).check()
  await modal.getByRole('checkbox',{name:'明细',exact:true}).check()
  await modal.getByPlaceholder('请输入').fill('遵义')
  control.exportReadError = {code:'artifact_corrupt',message:'导出文件损坏'}
  await submit.click()
  await expect(page.getByText('批量导出失败',{exact:true})).toBeVisible()
  expect(control.saves).toHaveLength(0)
  expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[0].outcome).toBe('failed')
  expect(control.requests.find(r=>r.path?.endsWith('daily-report/execute')).body.params).toEqual({region:'遵义'})
  control.exportReadError = undefined
  control.exportSaveError = {code:'canceled',message:'已取消保存'}
  await open.click()
  await submit.click()
  await expect(page.getByText('已取消导出',{exact:true})).toBeVisible()
  expect(control.saves).toHaveLength(0)
  expect(control.exportEvents.filter(e => !e.jobId.startsWith('RD-'))[1].outcome).toBe('canceled')
  control.exportSaveError = undefined
  await open.click()
  await submit.click()
  await expect.poll(()=>control.saves.length).toBe(1)
  const book = XLSX.read(Uint8Array.from(control.saves[0].bytes),{type:'array'})
  expect(book.SheetNames).toEqual(['数据安全','权益日常明细','明细'])
})

test('无数据导出权限时隐藏批量导出入口', async ({page}) => {
  await installNativeMock(page,{permissions:['resources.read'],menuIds:['menu:daily-menu']})
  await page.goto('/#resource:daily-menu')
  await expect(page.locator('.app-header')).toBeVisible()
  await expect(page.getByRole('button',{name:'批量导出'})).toHaveCount(0)
})
