import { writeFile } from 'node:fs/promises'
import { chromium } from '../../client/node_modules/@playwright/test/index.mjs'
import { installNativeMock } from './mock-native.mjs'

const phase = process.argv[2] || 'before'
if (!['before', 'after'].includes(phase)) throw new Error('Expected before or after')
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const report = { phase, time: new Date().toISOString(), cases: [] }
try {
  for (const scenario of ['normal', 'slow-ui', 'slow-font-css']) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } })
    const page = await context.newPage()
    await installNativeMock(page)
    await page.addInitScript(() => {
      window.__startupProfile = { commands: [], firstShell: null }
      const original = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        const sample = { command, start: performance.now() }
        window.__startupProfile.commands.push(sample)
        if (command === 'auth_restore') await new Promise(resolve => setTimeout(resolve, 500))
        try { return await original(command, args) }
        finally { sample.end = performance.now() }
      }
      const observer = new MutationObserver(() => {
        if (document.querySelector('.app-shell') && window.__startupProfile.firstShell === null) {
          window.__startupProfile.firstShell = performance.now()
        }
      })
      observer.observe(document, { subtree: true, childList: true })
    })
    let delayedRequests = 0
    if (scenario !== 'normal') await page.route(scenario === 'slow-ui' ? /\/src\/Application\.tsx(?:\?.*)?$/ : /\/src\/assets\/fonts\/fonts\.css(?:\?.*)?$/, async route => {
      delayedRequests++
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.continue()
    })
    await page.goto('http://localhost:1420/', { waitUntil: 'domcontentloaded' })
    await page.locator('.overview-workspace').waitFor({ timeout: 30000 })
    if (scenario !== 'normal' && delayedRequests === 0) throw new Error(`Delay was not applied: ${scenario}`)
    const metrics = await page.evaluate(() => ({
      ...window.__startupProfile,
      paints: performance.getEntriesByType('paint').map(({ name, startTime }) => ({ name, ms: Math.round(startTime) })),
    }))
    report.cases.push({ scenario, delayedRequests, simulatedRestoreMs: 500, simulatedAssetDelayMs: scenario === 'normal' ? 0 : 1500, ...metrics })
    await context.close()
  }
  await writeFile(new URL(`../results/startup-${phase}.json`, import.meta.url), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} finally { await browser.close() }
