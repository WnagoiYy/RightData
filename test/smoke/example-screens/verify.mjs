import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from '../../../client/node_modules/playwright/index.mjs'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(scriptDirectory, '../../..')
const screensRoot = join(projectRoot, 'server', 'app', 'example-screens')
const artifactsRoot = join(projectRoot, 'test', 'artifacts', 'example-screens')
const reportPath = join(projectRoot, 'test', 'results', 'example-screens.json')
const executablePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
}

function buildOrders() {
  const regions = ['华东', '华南', '华北', '西南']
  const products = ['无线鼠标', '机械键盘', '显示器', '扩展坞', '电脑支架', '移动硬盘']
  const prices = [8990, 29900, 129950, 19990, 12900, 45900]
  const statuses = ['已完成', '已完成', '已完成', '已发货', '待发货']
  const createdAt = new Date(Date.UTC(2026, 9, 23))

  return Array.from({ length: 120 }, (_, index) => {
    const product = index % products.length
    const quantity = (index * 7) % 9 + 1
    const date = new Date(createdAt)
    date.setUTCDate(date.getUTCDate() + index - 119)
    return {
      order_id: index + 1,
      order_date: date.toISOString().slice(0, 10),
      region: regions[Math.floor(index / 3) % regions.length],
      product: products[product],
      quantity,
      unit_price: (prices[product] / 100).toFixed(2),
      amount: (prices[product] * quantity / 100).toFixed(2),
      status: statuses[index % statuses.length],
    }
  })
}

async function serve(request, response) {
  const requestPath = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname)
  if (requestPath === '/favicon.ico') {
    response.writeHead(204).end()
    return
  }
  const requestedFile = requestPath.endsWith('/') ? `${requestPath}index.html` : requestPath
  const filePath = normalize(join(screensRoot, requestedFile))
  const relativePath = relative(screensRoot, filePath)
  if (relativePath.startsWith('..') || relativePath === '') {
    response.writeHead(404).end('Not found')
    return
  }
  try {
    const content = await readFile(filePath)
    response.writeHead(200, { 'Content-Type': mimeTypes[extname(filePath)] ?? 'application/octet-stream' })
    response.end(content)
  } catch {
    response.writeHead(404).end('Not found')
  }
}

async function text(page, selector) {
  return (await page.locator(selector).textContent())?.trim()
}

async function expectText(page, selector, expected) {
  assert.equal(await text(page, selector), expected, `${selector} should render ${JSON.stringify(expected)}`)
}

async function openScreen(browser, baseURL, screen, viewport, orders) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'zh-CN' })
  const page = await context.newPage()
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
  await page.addInitScript((rows) => {
    window.__queryCalls = []
    window.rightData = {
      async query(definitionId, params) {
        window.__queryCalls.push({ definitionId, params })
        return { rows }
      },
    }
  }, orders)
  await page.goto(`${baseURL}/${screen}/`, { waitUntil: 'networkidle' })
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rightdata:init', { detail: {} })))
  await page.waitForFunction(() => document.querySelector('output')?.textContent?.includes('120'))
  return { context, page, errors }
}

async function layoutSnapshot(page) {
  return page.evaluate(() => ({
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    documentWidth: document.documentElement.scrollWidth,
    documentHeight: document.documentElement.scrollHeight,
    mainWidth: document.querySelector('main')?.getBoundingClientRect().width,
    visibleArticles: [...document.querySelectorAll('article')].filter((element) => {
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }).length,
  }))
}

function assertLayout(layout, articleCount) {
  assert.ok(layout.documentWidth <= layout.viewportWidth + 1, `horizontal overflow: ${layout.documentWidth}px in ${layout.viewportWidth}px viewport`)
  assert.equal(layout.visibleArticles, articleCount, 'every dashboard panel should have a visible box')
  assert.ok(layout.mainWidth <= layout.viewportWidth + 1, 'main content should fit the viewport width')
}

async function verifySalesPulse(browser, baseURL, viewport, orders, screenshotName) {
  const { context, page, errors } = await openScreen(browser, baseURL, 'sales-pulse', viewport, orders)
  try {
    await expectText(page, '#orders', '120 笔订单')
    await expectText(page, '#completion', '60%')
    await expectText(page, '#status', '已更新 · 120 条')
    assert.equal(await page.locator('#region option').count(), 5, 'region selector should include all four regions')
    assert.equal(await page.locator('#product option').count(), 7, 'product selector should include all six products')
    assert.equal(await page.locator('#latest tr').count(), 7, 'latest orders should show seven rows')
    assert.deepEqual(await page.evaluate(() => window.__queryCalls), [{ definitionId: 'example-query-sales-orders', params: {} }])

    await page.selectOption('#region', '华东')
    await expectText(page, '#orders', '30 笔订单')
    await page.selectOption('#product', '无线鼠标')
    await expectText(page, '#orders', '10 笔订单')
    await page.selectOption('#product', '扩展坞')
    await expectText(page, '#orders', '0 笔订单')
    await expectText(page, '#latest .empty', '当前筛选没有订单')
    await page.selectOption('#region', '')
    await page.selectOption('#product', '')
    await expectText(page, '#orders', '120 笔订单')

    await page.click('#refresh')
    await page.waitForFunction(() => window.__queryCalls.length === 2)
    await expectText(page, '#status', '已更新 · 120 条')

    const layout = await layoutSnapshot(page)
    assertLayout(layout, 6)
    await page.screenshot({ path: join(artifactsRoot, screenshotName), fullPage: true })
    assert.deepEqual(errors, [], 'sales pulse should not emit browser errors')
    return { layout, queryCalls: await page.evaluate(() => window.__queryCalls.length) }
  } finally {
    await context.close()
  }
}

async function verifyFulfillmentBoard(browser, baseURL, viewport, orders, screenshotName) {
  const { context, page, errors } = await openScreen(browser, baseURL, 'fulfillment-board', viewport, orders)
  try {
    await expectText(page, '#completion', '60%')
    await expectText(page, '#completed-count', '72 / 120')
    await expectText(page, '#open-orders', '48')
    await expectText(page, '#status', '已同步 · 120 条')
    assert.equal(await page.locator('#regions button').count(), 5, 'region tabs should include all four regions')
    assert.deepEqual(await page.locator('#lanes .lane strong').allTextContents(), ['24', '24', '72'])
    assert.equal(await page.locator('#queue li').count(), 7, 'pending queue should show seven rows')

    await page.getByRole('button', { name: '华东', exact: true }).click()
    await expectText(page, '#scope', '华东')
    await expectText(page, '#status', '已同步 · 30 条')
    await page.getByRole('button', { name: '全部区域', exact: true }).click()
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('rightdata:params', { detail: { region: '不存在' } })))
    await expectText(page, '#completed-count', '0 / 0')
    await expectText(page, '#queue .empty', '当前没有待发货订单')
    assert.match(await text(page, '#backlog'), /当前没有待办订单/)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('rightdata:params', { detail: {} })))
    await expectText(page, '#status', '已同步 · 120 条')

    await page.click('#refresh')
    await page.waitForFunction(() => window.__queryCalls.length === 2)
    const layout = await layoutSnapshot(page)
    assertLayout(layout, 6)
    await page.screenshot({ path: join(artifactsRoot, screenshotName), fullPage: true })
    assert.deepEqual(errors, [], 'fulfillment board should not emit browser errors')
    return { layout, queryCalls: await page.evaluate(() => window.__queryCalls.length) }
  } finally {
    await context.close()
  }
}

const server = createServer((request, response) => void serve(request, response))
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
const address = server.address()
assert.ok(address && typeof address === 'object')
const baseURL = `http://127.0.0.1:${address.port}`
const orders = buildOrders()
assert.equal(orders.length, 120)

const browser = await chromium.launch({ executablePath, headless: true })
const startedAt = new Date().toISOString()
try {
  await mkdir(artifactsRoot, { recursive: true })
  const checks = {}
  for (const viewport of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'compact', width: 980, height: 760 }]) {
    checks[`sales-pulse-${viewport.name}`] = await verifySalesPulse(browser, baseURL, viewport, orders, `sales-pulse-${viewport.width}x${viewport.height}.png`)
    checks[`fulfillment-board-${viewport.name}`] = await verifyFulfillmentBoard(browser, baseURL, viewport, orders, `fulfillment-board-${viewport.width}x${viewport.height}.png`)
  }
  const report = {
    status: 'passed',
    startedAt,
    completedAt: new Date().toISOString(),
    fixture: { rows: orders.length, regions: 4, products: 6, completed: 72, shipped: 24, pending: 24 },
    checks,
  }
  await Promise.all([
    mkdir(dirname(reportPath), { recursive: true }),
    writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`),
  ])
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser.close()
  await new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()))
}
