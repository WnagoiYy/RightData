const DEFINITION_ID = 'example-query-sales-orders'
const SVG_NS = 'http://www.w3.org/2000/svg'

const elements = {
  region: document.querySelector('#region'),
  product: document.querySelector('#product'),
  refresh: document.querySelector('#refresh'),
  status: document.querySelector('#status'),
  range: document.querySelector('#range'),
  revenue: document.querySelector('#revenue'),
  orders: document.querySelector('#orders'),
  average: document.querySelector('#average'),
  completion: document.querySelector('#completion'),
  statusBars: document.querySelector('#status-bars'),
  trend: document.querySelector('#trend'),
  trendPeak: document.querySelector('#trend-peak'),
  trendStart: document.querySelector('#trend-start'),
  trendEnd: document.querySelector('#trend-end'),
  regions: document.querySelector('#regions'),
  products: document.querySelector('#products'),
  latest: document.querySelector('#latest'),
  orderNote: document.querySelector('#order-note'),
}

let sourceRows = []
let requestSequence = 0
let bridgeParams = {}

function amount(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function money(value, compact = false) {
  return new Intl.NumberFormat('zh-CN', {
    style: 'currency', currency: 'CNY',
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact ? 1 : 0,
  }).format(value)
}

function dateLabel(value) {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  return match ? `${match[2]}.${match[3]}` : '--'
}

function sumBy(rows, field) {
  const values = new Map()
  for (const row of rows) {
    const key = String(row[field] ?? '未知')
    values.set(key, (values.get(key) ?? 0) + amount(row.amount))
  }
  return [...values.entries()].sort((a, b) => b[1] - a[1])
}

function countBy(rows, field) {
  const values = new Map()
  for (const row of rows) {
    const key = String(row[field] ?? '未知')
    values.set(key, (values.get(key) ?? 0) + 1)
  }
  return [...values.entries()].sort((a, b) => b[1] - a[1])
}

function replaceOptions(select, values, current) {
  const fragment = document.createDocumentFragment()
  const all = document.createElement('option')
  all.value = ''
  all.textContent = select === elements.region ? '全部区域' : '全部商品'
  fragment.append(all)
  for (const value of values) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = value
    fragment.append(option)
  }
  select.replaceChildren(fragment)
  select.value = values.includes(current) ? current : ''
}

function currentRows() {
  return sourceRows.filter((row) => {
    const region = elements.region.value || String(bridgeParams.region ?? '')
    const product = elements.product.value || String(bridgeParams.product ?? '')
    return (!region || row.region === region) && (!product || row.product === product)
  })
}

function makeSVG(name, attributes = {}) {
  const node = document.createElementNS(SVG_NS, name)
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value))
  return node
}

function drawTrend(rows) {
  const byDate = new Map()
  for (const row of rows) byDate.set(row.order_date, (byDate.get(row.order_date) ?? 0) + amount(row.amount))
  const points = [...byDate.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  elements.trend.replaceChildren()
  if (!points.length) {
    elements.trendPeak.textContent = '峰值 --'
    elements.trendStart.textContent = '--'
    elements.trendEnd.textContent = '--'
    return
  }
  const width = 720
  const height = 180
  const top = 18
  const bottom = 158
  const max = Math.max(...points.map((item) => item[1]), 1)
  const coordinates = points.map((item, index) => {
    const x = points.length === 1 ? width / 2 : index * width / (points.length - 1)
    const y = bottom - (item[1] / max) * (bottom - top)
    return [x, y]
  })
  for (let line = 0; line < 4; line += 1) {
    const y = top + line * (bottom - top) / 3
    elements.trend.append(makeSVG('line', { x1: 0, y1: y, x2: width, y2: y, stroke: 'rgba(182,219,235,.09)', 'stroke-width': 1 }))
  }
  const linePath = coordinates.map((point, index) => `${index ? 'L' : 'M'}${point[0].toFixed(2)},${point[1].toFixed(2)}`).join(' ')
  const areaPath = `${linePath} L${width},${height} L0,${height} Z`
  const gradient = makeSVG('linearGradient', { id: 'trend-fill', x1: 0, x2: 0, y1: 0, y2: 1 })
  gradient.append(makeSVG('stop', { offset: 0, 'stop-color': '#55e5ff', 'stop-opacity': .28 }))
  gradient.append(makeSVG('stop', { offset: 1, 'stop-color': '#55e5ff', 'stop-opacity': 0 }))
  const defs = makeSVG('defs')
  defs.append(gradient)
  elements.trend.append(defs)
  elements.trend.append(makeSVG('path', { d: areaPath, fill: 'url(#trend-fill)' }))
  elements.trend.append(makeSVG('path', { d: linePath, fill: 'none', stroke: '#55e5ff', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }))
  const peakIndex = points.findIndex((item) => item[1] === max)
  const peak = coordinates[peakIndex]
  elements.trend.append(makeSVG('circle', { cx: peak[0], cy: peak[1], r: 4, fill: '#061019', stroke: '#ffca65', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }))
  elements.trendPeak.textContent = `峰值 ${money(max, true)}`
  elements.trendStart.textContent = dateLabel(points[0][0])
  elements.trendEnd.textContent = dateLabel(points.at(-1)[0])
}

function renderStatus(rows) {
  const counts = countBy(rows, 'status')
  const total = Math.max(rows.length, 1)
  const complete = counts.find(([name]) => name === '已完成')?.[1] ?? 0
  elements.completion.textContent = `${Math.round(complete / total * 100)}%`
  const tones = { 已完成: '#67e0a3', 已发货: '#55e5ff', 待发货: '#ffca65' }
  const fragment = document.createDocumentFragment()
  for (const [name, count] of counts) {
    const row = document.createElement('div')
    row.className = 'status-row'
    const label = document.createElement('span')
    label.textContent = name
    const value = document.createElement('strong')
    value.textContent = String(count)
    const bar = document.createElement('i')
    bar.style.setProperty('--fill', `${count / total * 100}%`)
    bar.style.setProperty('--tone', tones[name] ?? '#a9bdc9')
    row.append(label, value, bar)
    fragment.append(row)
  }
  elements.statusBars.replaceChildren(fragment)
}

function renderRegions(rows) {
  const values = sumBy(rows, 'region')
  const max = Math.max(...values.map((item) => item[1]), 1)
  const fragment = document.createDocumentFragment()
  values.forEach(([name, value], index) => {
    const row = document.createElement('div')
    row.className = 'rank-row'
    const rank = document.createElement('b')
    rank.textContent = String(index + 1).padStart(2, '0')
    const label = document.createElement('span')
    label.textContent = name
    const bar = document.createElement('i')
    bar.style.setProperty('--fill', `${value / max * 100}%`)
    const total = document.createElement('strong')
    total.textContent = money(value, true)
    row.append(rank, label, bar, total)
    fragment.append(row)
  })
  elements.regions.replaceChildren(fragment)
}

function renderProducts(rows) {
  const values = sumBy(rows, 'product')
  const max = Math.max(...values.map((item) => item[1]), 1)
  const fragment = document.createDocumentFragment()
  for (const [name, value] of values) {
    const cell = document.createElement('div')
    cell.className = 'product-cell'
    const label = document.createElement('span')
    label.textContent = name
    label.title = name
    const total = document.createElement('strong')
    total.textContent = money(value, true)
    const bar = document.createElement('i')
    bar.style.setProperty('--fill', `${value / max * 100}%`)
    cell.append(label, total, bar)
    fragment.append(cell)
  }
  elements.products.replaceChildren(fragment)
}

function renderLatest(rows) {
  const latest = [...rows].sort((a, b) => String(b.order_date).localeCompare(String(a.order_date)) || Number(b.order_id) - Number(a.order_id)).slice(0, 7)
  const fragment = document.createDocumentFragment()
  const tones = { 已完成: '#67e0a3', 已发货: '#55e5ff', 待发货: '#ffca65' }
  for (const item of latest) {
    const row = document.createElement('tr')
    const values = [dateLabel(item.order_date), item.product, item.region]
    for (const value of values) {
      const cell = document.createElement('td')
      cell.textContent = String(value ?? '--')
      row.append(cell)
    }
    const status = document.createElement('td')
    const badge = document.createElement('span')
    badge.className = 'state'
    badge.style.setProperty('--tone', tones[item.status] ?? '#a9bdc9')
    badge.textContent = String(item.status ?? '--')
    status.append(badge)
    row.append(status)
    const value = document.createElement('td')
    value.className = 'number'
    value.textContent = money(amount(item.amount))
    row.append(value)
    fragment.append(row)
  }
  if (!latest.length) {
    const row = document.createElement('tr')
    const cell = document.createElement('td')
    cell.colSpan = 5
    cell.className = 'empty'
    cell.textContent = '当前筛选没有订单'
    row.append(cell)
    fragment.append(row)
  }
  elements.latest.replaceChildren(fragment)
  elements.orderNote.textContent = latest.length ? `显示最新 ${latest.length} 笔` : '按日期排序'
}

function render() {
  const rows = currentRows()
  const total = rows.reduce((sum, row) => sum + amount(row.amount), 0)
  elements.revenue.textContent = money(total, true)
  elements.orders.textContent = `${rows.length.toLocaleString('zh-CN')} 笔订单`
  elements.average.textContent = `客单价 ${rows.length ? money(total / rows.length) : '--'}`
  const dates = rows.map((row) => String(row.order_date)).sort()
  elements.range.textContent = dates.length ? `${dateLabel(dates[0])} — ${dateLabel(dates.at(-1))}` : '当前无数据'
  drawTrend(rows)
  renderStatus(rows)
  renderRegions(rows)
  renderProducts(rows)
  renderLatest(rows)
  elements.status.textContent = `已更新 · ${rows.length} 条`
}

function applyRows(rows) {
  sourceRows = rows.map((row) => ({ ...row, region: String(row.region ?? ''), product: String(row.product ?? ''), status: String(row.status ?? '') }))
  const selectedRegion = elements.region.value
  const selectedProduct = elements.product.value
  replaceOptions(elements.region, [...new Set(sourceRows.map((row) => row.region))].filter(Boolean).sort(), selectedRegion)
  replaceOptions(elements.product, [...new Set(sourceRows.map((row) => row.product))].filter(Boolean).sort(), selectedProduct)
  render()
}

async function load() {
  if (!window.rightData?.query) {
    elements.status.textContent = '请在大屏容器中打开'
    return
  }
  const sequence = ++requestSequence
  elements.refresh.disabled = true
  elements.status.textContent = '正在同步'
  try {
    const result = await window.rightData.query(DEFINITION_ID, {})
    if (sequence !== requestSequence) return
    applyRows(Array.isArray(result?.rows) ? result.rows : [])
  } catch (error) {
    if (sequence !== requestSequence) return
    elements.status.textContent = error instanceof Error ? error.message : '数据加载失败'
  } finally {
    if (sequence === requestSequence) elements.refresh.disabled = false
  }
}

elements.region.addEventListener('change', render)
elements.product.addEventListener('change', render)
elements.refresh.addEventListener('click', () => void load())
window.addEventListener('rightdata:params', (event) => {
  bridgeParams = event.detail && typeof event.detail === 'object' ? event.detail : {}
  render()
})
window.addEventListener('rightdata:init', () => void load())
