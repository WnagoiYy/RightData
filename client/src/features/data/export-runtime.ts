import type { ExportStamp } from './export-stamp'
import { startFileWorker } from './file-worker'
import { batchWorkbook, exportNdjsonToXlsx, type ExportSheet } from './export-utils'

type Input = { stamp: ExportStamp } & ({ bytes: Uint8Array; name: string } | { sheets: ExportSheet[]; maxRows: number })
async function build(input: Input) {
  return 'sheets' in input ? batchWorkbook(input.sheets, input.maxRows, input.stamp) : (await exportNdjsonToXlsx(input.bytes, input.name, { stamp: input.stamp })).bytes
}
type Reply = { bytes: Uint8Array } | { error: string }

// This lazy module is also the worker entry. Both contexts use the same local
// SheetJS asset, including in an offline Tauri installation.
if (typeof window === 'undefined' && typeof self !== 'undefined') {
  self.onmessage = async ({ data }: MessageEvent<Input>) => {
    try {
      const bytes = await build(data)
      self.postMessage({ bytes }, { transfer: [bytes.buffer as ArrayBuffer] })
    } catch (error) {
      self.postMessage({ error: error instanceof Error ? error.message : '生成 Excel 失败' })
    }
  }
  self.postMessage({ ready: true })
}

// Tabs share the same conversion slot. A failed export must not block the next.
let available = Promise.resolve()
export function workbookBytes(bytes: Uint8Array, name: string, stamp: ExportStamp): Promise<Uint8Array> {
  return enqueue({ bytes, name, stamp })
}

export function batchWorkbookBytes(sheets: ExportSheet[], maxRows: number, stamp: ExportStamp, signal?: AbortSignal) {
  return enqueue({ sheets, maxRows, stamp }, signal)
}

function enqueue(input: Input, signal?: AbortSignal) {
  const result = available.then(() => convert(input, signal))
  available = result.then(() => {}, () => {})
  return result
}

// Consume a freshly downloaded artifact. No worker survives the conversion.
async function convert(input: Input, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted()
  const inline = () => build(input)
  if ('bytes' in input && input.bytes.length < 512 * 1024) return inline()
  const worker = await startFileWorker(import.meta.url, 'rightdata-excel', signal)
  if (!worker) {
    signal?.throwIfAborted()
    return inline()
  }
  let abort: (() => void) | undefined
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      abort = () => reject(signal?.reason)
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      worker.onerror = worker.onmessageerror = () => reject(new Error('生成 Excel 失败'))
      worker.onmessage = ({ data }: MessageEvent<Reply>) => {
        if ('error' in data) reject(new Error(data.error))
        else resolve(data.bytes)
      }
      const parts = 'sheets' in input ? input.sheets : [input]
      const transfers = parts.flatMap(part => {
        if (!('bytes' in part)) return []
        if (!(part.bytes.buffer instanceof ArrayBuffer) || part.bytes.byteLength !== part.bytes.buffer.byteLength) part.bytes = part.bytes.slice()
        return [part.bytes.buffer as ArrayBuffer]
      })
      try {
        worker.postMessage(input, transfers)
      } catch {
        resolve(inline())
      }
    })
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    worker.terminate()
  }
}
