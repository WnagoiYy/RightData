// Wait for the offline module to load before sending a file. Older WebViews
// may expose Worker but reject module scripts or the local asset protocol.
export function startFileWorker(url: string, name: string, signal?: AbortSignal): Promise<Worker | null> {
  if (typeof Worker === 'undefined' || signal?.aborted) return Promise.resolve(null)
  return new Promise(resolve => {
    let worker: Worker
    try {
      worker = new Worker(url, { type: 'module', name })
    } catch {
      resolve(null)
      return
    }
    const fallback = () => finish(false)
    const timer = window.setTimeout(fallback, 10000)
    function finish(ready: boolean) {
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', fallback)
      worker.onmessage = worker.onerror = worker.onmessageerror = null
      if (!ready) worker.terminate()
      resolve(ready ? worker : null)
    }
    signal?.addEventListener('abort', fallback, { once: true })
    worker.onerror = worker.onmessageerror = fallback
    worker.onmessage = ({ data }) => finish(data?.ready === true)
  })
}
