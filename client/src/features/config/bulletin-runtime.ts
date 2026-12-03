// Parameter templating and RDP lifecycle are adapted from the previous H5 runtime.
// Queries remain inside the current parent-frame permission bridge.
export function bulletinRuntime() {
  type Params = Record<string, unknown>
  type Result = { fields: { name: string; type?: string }[]; rows: Record<string, unknown>[]; total: number }
  const host = window as unknown as { rightData: { capture: (options?: { type?: string }) => Promise<string>; querySource: (key: string, params: Params) => Promise<Result> }; rightDataParams?: Params; RDP: unknown }
  let params: Params = {}
  let ready = false
  let signature = ''
  let autoKeys = new Set<string>()
  const callbacks: (() => void)[] = []
  const changes: ((params: Params) => void)[] = []
  const templates = new WeakMap<Node, string>()
  const cache = new Map<string, Promise<Result>>()
  function replaceParameters() {
    const root = document.getElementById('h5-root') || document.body
    if (!root) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (!node.parentElement || ['SCRIPT', 'STYLE'].includes(node.parentElement.tagName)) continue
      const original = templates.get(node) ?? node.textContent ?? ''
      if (!original.includes('{{')) continue
      templates.set(node, original)
      node.textContent = original.replace(/\{\{\s*params\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, key: string) => {
        const value = params[key]
        return Array.isArray(value) ? value.join('、') : value == null ? '' : String(value)
      })
    }
  }
  function query(key: string, overrides: Params = {}) {
    const values = { ...params, ...overrides }
    const token = JSON.stringify([key, values])
    let task = cache.get(token)
    if (!task) {
      task = host.rightData.querySource(key, values).then(result => ({ ...result, columns: result.fields, rowCount: result.total, truncated: result.total > result.rows.length }))
      cache.set(token, task)
      task.catch(() => cache.delete(token))
    }
    return task
  }
  host.RDP = {
    ready(callback: () => void) { if (ready) callback(); else callbacks.push(callback) },
    getParams: () => ({ ...params }), getParam: (key: string) => params[key],
    onParamsChange(callback: (values: Params) => void) { changes.push(callback); return () => { const index = changes.indexOf(callback); if (index >= 0) changes.splice(index, 1) } },
    query, capture: (options?: { type?: string }) => host.rightData.capture(options),
    refresh(key: string) { return autoKeys.has(key) ? query(key) : Promise.resolve({ columns: [], fields: [], rows: [], rowCount: 0, total: 0, truncated: false }) },
  }
  window.addEventListener('rightdata:params', event => {
    const detail = (event as CustomEvent<Params>).detail
    const next = JSON.stringify(detail)
    if (ready && signature === next) return
    signature = next; params = detail; cache.clear()
    replaceParameters()
    if (!ready) { ready = true; callbacks.splice(0).forEach(callback => callback()) }
    else changes.forEach(callback => callback({ ...params }))
  })
  window.addEventListener('rightdata:sources', event => {
    autoKeys = new Set((event as CustomEvent<string[]>).detail)
  })
}

