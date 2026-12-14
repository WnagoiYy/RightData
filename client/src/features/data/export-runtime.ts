import { startFileWorker } from './file-worker'
import { exportNdjsonToXlsx } from './export-utils'

type Input = { bytes: Uint8Array; name: string }
type Reply = { bytes: Uint8Array } | { error: string }

// This lazy module is also the worker entry. Both contexts use the same local
// SheetJS asset, including in an offline Tauri installation.
if (typeof window === 'undefined' && typeof self !== 'undefined') {
  self.onmessage = async ({ data }: MessageEvent<Input>) => {
    try {
      const { bytes } = await exportNdjsonToXlsx(data.bytes, data.name)
      self.postMessage({ bytes }, { transfer: [bytes.buffer as ArrayBuffer] })
    } catch (error) {
      self.postMessage({ error: error instanceof Error ? error.message : '生成 Excel 失败' })
    }
  }
  self.postMessage({ ready: true })
}

// Tabs share the same conversion slot. A failed export must not block the next.
let available = Promise.resolve()
export function workbookBytes(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const result = available.then(() => convert(bytes, name))
  available = result.then(() => {}, () => {})
  return result
}

// Consume a freshly downloaded artifact. No worker survives the conversion.
async function convert(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const inline = async () => (await exportNdjsonToXlsx(bytes, name)).bytes
  if (bytes.length < 512 * 1024) return inline()
  const worker = await startFileWorker(import.meta.url, 'rightdata-excel')
  if (!worker) return inline()
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      worker.onerror = worker.onmessageerror = () => reject(new Error('生成 Excel 失败'))
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ('error' in data) reject(new Error(data.error))
        else resolve(data.bytes)
      }
      const input = bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
        ? bytes : bytes.slice()
      try {
        worker.postMessage({ bytes: input, name }, [input.buffer as ArrayBuffer])
      } catch {
        resolve(inline())
      }
    })
  } finally {
    worker.terminate()
  }
}
