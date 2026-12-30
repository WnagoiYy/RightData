import { openImportWorkbook, type ParsedWorkbook } from './import-workbook'
import type { ImportMapping, ParsedDataFile } from './types'
import { createImportCsv } from './data-utils'
import { startFileWorker } from './file-worker'

export type SheetPreview = ParsedDataFile & { rowCount: number }
type CsvUpload = { name: string; type: string; buffer: ArrayBuffer; sha256: string }
export type ImportSession = {
  file: File
  sheetNames: string[]
  preview: (name: string) => Promise<SheetPreview>
  csv: (name: string, mappings: ImportMapping[]) => Promise<CsvUpload>
}

function preview(book: ParsedWorkbook, name: string): SheetPreview {
  const data = book.readSheet(name)
  return { ...data, rows: data.rows.slice(0, 50), rowCount: data.rows.length }
}

async function csv(book: ParsedWorkbook, name: string, mappings: ImportMapping[]): Promise<CsvUpload> {
  return importCsvPayload(book.readSheet(name), mappings)
}

export async function importCsvPayload(data: ParsedDataFile, mappings: ImportMapping[]): Promise<CsvUpload> {
  const file = createImportCsv(data, mappings)
  const buffer = await file.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return { name: file.name, type: file.type, buffer, sha256 }
}

type Command = { file: File } | { sheet: string; mappings?: ImportMapping[] }
type Reply = { id: number; value?: string[] | SheetPreview | CsvUpload; error?: string }

// The worker owns the original workbook and complete rows. Only a preview
// and the final mapped CSV cross the boundary, never a copy of the row set.
if (typeof window === 'undefined' && typeof self !== 'undefined') {
  let book: ParsedWorkbook
  self.onmessage = async ({ data }: MessageEvent<{ id: number; command: Command }>) => {
    const { id, command } = data
    try {
      if ('file' in command) {
        book = await openImportWorkbook(command.file)
        self.postMessage({ id, value: book.sheetNames })
      } else if (command.mappings) {
        const value = await csv(book, command.sheet, command.mappings)
        self.postMessage({ id, value }, { transfer: [value.buffer] })
      } else {
        self.postMessage({ id, value: preview(book, command.sheet) })
      }
    } catch (error) {
      self.postMessage({ id, error: error instanceof Error ? error.message : '读取工作表失败' })
    }
  }
  self.postMessage({ ready: true })
}

export async function openImportSession(file: File, signal: AbortSignal): Promise<ImportSession> {
  const worker = file.size >= 256 * 1024 || (/\.xlsx$/i.test(file.name) && file.size >= 64 * 1024)
    ? await startFileWorker(import.meta.url, 'rightdata-import', signal) : null
  if (signal.aborted) {
    worker?.terminate()
    throw new DOMException('已取消', 'AbortError')
  }
  if (!worker) {
    const book = await openImportWorkbook(file)
    return {
      file, sheetNames: book.sheetNames,
      preview: async name => preview(book, name),
      csv: (name, mappings) => csv(book, name, mappings),
    }
  }

  let next = 0
  const pending = new Map<number, (reply: Reply) => void>()
  let failure = ''
  function close(error: string) {
    failure = error
    worker?.terminate()
    signal.removeEventListener('abort', abort)
    for (const [id, receive] of pending) receive({ id, error })
    pending.clear()
  }
  const abort = () => close('已取消')
  signal.addEventListener('abort', abort, { once: true })
  worker.onerror = worker.onmessageerror = () => close('读取工作表失败')
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    pending.get(data.id)?.(data)
    pending.delete(data.id)
  }
  const request = <T>(command: Command) => new Promise<T>((resolve, reject) => {
    if (failure) return reject(new Error(failure))
    const id = ++next
    pending.set(id, reply => reply.error ? reject(new Error(reply.error)) : resolve(reply.value as T))
    try {
      worker.postMessage({ id, command })
    } catch (error) {
      pending.delete(id)
      reject(error)
    }
  })
  try {
    const sheetNames = await request<string[]>({ file })
    return {
      file, sheetNames,
      preview: sheet => request<SheetPreview>({ sheet }),
      csv: (sheet, mappings) => request<CsvUpload>({ sheet, mappings }),
    }
  } catch (error) {
    close('读取工作表失败')
    throw error
  }
}
