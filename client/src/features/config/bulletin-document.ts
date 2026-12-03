import { sandboxDocument } from './core'

// Old templates refer to these bundled libraries. Resolve only these exact local
// paths; all other script sources remain subject to the sandbox CSP.
export async function bulletinDocument(html: string, channel: string): Promise<string> {
  if (!/\bvendor\/(?:echarts\.min|chart\.umd\.min|rdp-runtime)\.js/i.test(html)) return sandboxDocument(html, channel)
  const document = new DOMParser().parseFromString(html, 'text/html')
  await Promise.all(Array.from(document.querySelectorAll('script[src]')).map(async element => {
    const source = element.getAttribute('src') ?? ''
    const match = source.match(/^(?:\.\/|\/h5-runtime\/)?vendor\/(echarts\.min|chart\.umd\.min|rdp-runtime)\.js$/)
    if (!match) return
    if (match[1] === 'rdp-runtime') { element.remove(); return }
    const library = match[1] === 'echarts.min'
      ? await import('../../../node_modules/echarts/dist/echarts.min.js?raw')
      : await import('../../../node_modules/chart.js/dist/chart.umd.min.js?raw')
    const script = document.createElement('script')
    script.textContent = library.default.replace(/<\/script/gi, '<\\/script')
    element.replaceWith(script)
  }))
  return sandboxDocument(`<!doctype html>${document.documentElement.outerHTML}`, channel)
}
