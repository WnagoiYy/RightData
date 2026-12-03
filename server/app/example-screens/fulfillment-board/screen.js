const DEFINITION_ID = 'example-query-sales-orders'
const STATUS_ORDER = ['待发货', '已发货', '已完成']
const STATUS_TONES = { 待发货: '#ef7f63', 已发货: '#f0b857', 已完成: '#c8f169' }

const elements = {
  regions: document.querySelector('#regions'),
  refresh: document.querySelector('#refresh'),
  status: document.querySelector('#status'),
  scope: document.querySelector('#scope'),
  completionRing: document.querySelector('#completion-ring'),
  completion: document.querySelector('#completion'),
  completedCount: document.querySelector('#completed-count'),
  revenue: document.querySelector('#revenue'),
  dateRange: document.querySelector('#date-range'),
  lanes: document.querySelector('#lanes'),
  openOrders: document.querySelector('#open-orders'),
  pressureFill: document.querySelector('#pressure-fill'),
  pendingValue: document.querySelector('#pending-value'),
  shippingValue: document.querySelector('#shipping-value'),
  openProducts: document.querySelector('#open-products'),
  matrix: document.querySelector('#matrix'),
  backlog: document.querySelector('#backlog'),
  queue: document.querySelector('#queue'),
  queueNote: document.querySelector('#queue-note'),
}

let sourceRows = []
let selectedRegion = ''
let bridgeParams = {}
let requestSequence = 0

function number(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function money(value, compact = false) {
  return new Intl.NumberFormat('zh-CN', {
    style: 'currency', currency: 'CNY', notation: compact ? 'compact' : 'standard', maximumFractionDigits: compact ? 1 : 0,
  }).format(value)
}

function dateLabel(value) {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  return match ? `${match[2]}.${match[3]}` : '--'
}

function sum(rows) { return rows.reduce((total, row) => total + number(row.amount), 0) }

function rowsInScope() {
  const external = String(bridgeParams.region ?? '')
  const region = selectedRegion || external
  return sourceRows.filter((row) => !region || row.region === region)
}

function rowsForStatus(rows, status) { return rows.filter((row) => row.status === status) }

function renderTabs() {
  const regions = [...new Set(sourceRows.map((row) => row.region))].filter(Boolean).sort()
  const fragment = document.createDocumentFragment()
  for (const region of ['', ...regions]) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.region = region
    button.className = selectedRegion === region ? 'active' : ''
    button.textContent = region || '全部区域'
    button.addEventListener('click', () => {
      selectedRegion = region
      renderTabs()
      render()
    })
    fragment.append(button)
  }
  elements.regions.replaceChildren(fragment)
}

function renderCompletion(rows) {
  const completed = rowsForStatus(rows, '已完成').length
  const ratio = rows.length ? completed / rows.length : 0
  elements.completionRing.style.setProperty('--completion', `${ratio * 360}deg`)
  elements.completion.textContent = `${Math.round(ratio * 100)}%`
  elements.completedCount.textContent = `${completed} / ${rows.length}`
  elements.revenue.textContent = money(sum(rows), true)
  const dates = rows.map((row) => String(row.order_date)).sort()
  elements.dateRange.textContent = dates.length ? `${dateLabel(dates[0])} — ${dateLabel(dates.at(-1))}` : '--'
}

function renderLanes(rows) {
  const fragment = document.createDocumentFragment()
  STATUS_ORDER.forEach((status, index) => {
    const items = rowsForStatus(rows, status)
    const lane = document.createElement('div')
    lane.className = 'lane'
    lane.style.setProperty('--tone', STATUS_TONES[status])
    const marker = document.createElement('b')
    marker.className = 'lane-index'
    marker.textContent = `0${index + 1}`
    const count = document.createElement('strong')
    count.textContent = items.length.toLocaleString('zh-CN')
    const label = document.createElement('span')
    label.textContent = status
    const value = document.createElement('small')
    value.textContent = money(sum(items), true)
    lane.append(marker, count, label, value)
    fragment.append(lane)
  })
  elements.lanes.replaceChildren(fragment)
}

function renderPressure(rows) {
  const pending = rowsForStatus(rows, '待发货')
  const shipping = rowsForStatus(rows, '已发货')
  const open = [...pending, ...shipping]
  const ratio = rows.length ? open.length / rows.length : 0
  elements.openOrders.textContent = open.length.toLocaleString('zh-CN')
  elements.pressureFill.style.width = `${ratio * 100}%`
  elements.pendingValue.textContent = money(sum(pending), true)
  elements.shippingValue.textContent = money(sum(shipping), true)
  elements.openProducts.textContent = String(new Set(open.map((row) => row.product)).size)
}

function renderMatrix() {
  const regions = [...new Set(sourceRows.map((row) => row.region))].filter(Boolean).sort()
  const fragment = document.createDocumentFragment()
  for (const region of regions) {
    const rows = sourceRows.filter((row) => row.region === region)
    const row = document.createElement('div')
    row.className = 'matrix-row'
    const label = document.createElement('span')
    label.textContent = region
    const segments = document.createElement('div')
    segments.className = 'segments'
    for (const status of STATUS_ORDER) {
      const segment = document.createElement('i')
      segment.style.setProperty('--fill', `${rows.length ? rowsForStatus(rows, status).length / rows.length * 100 : 0}%`)
      segment.style.setProperty('--tone', STATUS_TONES[status])
      segment.title = `${status} ${rowsForStatus(rows, status).length}`
      segments.append(segment)
    }
    const complete = document.createElement('strong')
    complete.textContent = `${rows.length ? Math.round(rowsForStatus(rows, '已完成').length / rows.length * 100) : 0}%`
    row.append(label, segments, complete)
    fragment.append(row)
  }
  const legend = document.createElement('div')
  legend.className = 'matrix-legend'
  for (const status of STATUS_ORDER) {
    const item = document.createElement('span')
    const dot = document.createElement('i')
    dot.style.setProperty('--tone', STATUS_TONES[status])
    item.append(dot, status)
    legend.append(item)
  }
  fragment.append(legend)
  elements.matrix.replaceChildren(fragment)
}

function renderBacklog(rows) {
  const grouped = new Map()
  for (const row of rows.filter((item) => item.status !== '已完成')) {
    const current = grouped.get(row.product) ?? { value: 0, count: 0 }
    current.value += number(row.amount)
    current.count += 1
    grouped.set(row.product, current)
  }
  const values = [...grouped.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, 6)
  const fragment = document.createDocumentFragment()
  for (const [product, item] of values) {
    const cell = document.createElement('div')
    cell.className = 'backlog-item'
    const label = document.createElement('span')
    label.textContent = product
    label.title = product
    const value = document.createElement('strong')
    value.textContent = money(item.value, true)
    const count = document.createElement('small')
    count.textContent = `${item.count} 笔待办`
    cell.append(label, value, count)
    fragment.append(cell)
  }
  if (!values.length) {
    const cell = document.createElement('div')
    cell.className = 'backlog-item'
    cell.textContent = '当前没有待办订单'
    fragment.append(cell)
  }
  elements.backlog.replaceChildren(fragment)
}

function renderQueue(rows) {
  const pending = rows.filter((row) => row.status === '待发货').sort((a, b) => String(b.order_date).localeCompare(String(a.order_date)) || number(b.order_id) - number(a.order_id)).slice(0, 7)
  const fragment = document.createDocumentFragment()
  for (const item of pending) {
    const row = document.createElement('li')
    const detail = document.createElement('div')
    const product = document.createElement('span')
    product.textContent = item.product
    const meta = document.createElement('small')
    meta.textContent = `${item.region} · ${dateLabel(item.order_date)} · ${item.quantity} 件`
    detail.append(product, meta)
    const value = document.createElement('strong')
    value.textContent = money(number(item.amount))
    row.append(detail, value)
    fragment.append(row)
  }
  if (!pending.length) {
    const item = document.createElement('li')
    item.className = 'empty'
    item.textContent = '当前没有待发货订单'
    fragment.append(item)
  }
  elements.queue.replaceChildren(fragment)
  elements.queueNote.textContent = pending.length ? `显示最近 ${pending.length} 笔` : '优先处理'
}

function render() {
  const rows = rowsInScope()
  const external = String(bridgeParams.region ?? '')
  elements.scope.textContent = selectedRegion || external || '全部区域'
  renderCompletion(rows)
  renderLanes(rows)
  renderPressure(rows)
  renderMatrix()
  renderBacklog(rows)
  renderQueue(rows)
  elements.status.textContent = `已同步 · ${rows.length} 条`
}

function applyRows(rows) {
  sourceRows = rows.map((row) => ({ ...row, region: String(row.region ?? ''), product: String(row.product ?? ''), status: String(row.status ?? '') }))
  renderTabs()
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

elements.refresh.addEventListener('click', () => void load())
window.addEventListener('rightdata:params', (event) => {
  bridgeParams = event.detail && typeof event.detail === 'object' ? event.detail : {}
  render()
})
window.addEventListener('rightdata:init', () => void load())
