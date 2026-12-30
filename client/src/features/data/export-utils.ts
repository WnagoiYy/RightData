import { secureWorkbook } from './secure-workbook'
import type { ExportStamp } from './export-stamp'
import * as XLSX from 'xlsx/dist/xlsx.full.min.js'
import type { DataField } from './types'

const EXCEL_MAX_DATA_ROWS = 1_048_575

type ExportSchema = { type: 'schema'; fields: DataField[] }
type ExportChunk = { type: 'chunk'; rows: unknown[][] }
type ExportComplete = { type: 'complete'; complete: boolean; totalRows: string | number; sha256: string }

export type ExportWorkbook = {
  bytes: Uint8Array
  fields: DataField[]
  rowCount: number
  sheetCount: number
}

export type ExportWorkbookOptions = {
  stamp?: ExportStamp
  maxRowsPerSheet?: number
}

function losslessJson(line: string): unknown {
  // Current servers send exact values as strings. Only rewrite bare numeric
  // tokens from older artifacts, leaving quoted text and escapes untouched.
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  let start = 0
  let output = ''
  for (let index = 0; index < line.length; index++) {
    const character = line[index]
    if (character === '"') {
      while (++index < line.length && line[index] !== '"') {
        if (line[index] === '\\') index++
      }
      continue
    }
    if (character !== '-' && (character < '0' || character > '9')) continue
    number.lastIndex = index
    const numeric = number.exec(line)
    if (!numeric) continue
    output += line.slice(start, index) + `"${numeric[0]}"`
    start = number.lastIndex
    index = start - 1
  }
  return JSON.parse(start ? output + line.slice(start) : line) as unknown
}

function numericType(dataType: string): 'exact' | 'safe-integer' | 'float' | null {
  const type = dataType.toUpperCase()
  if (type.includes('BIGINT') || type.includes('HUGEINT') || type.startsWith('DECIMAL')) return 'exact'
  if (/^(TINYINT|SMALLINT|INTEGER|UTINYINT|USMALLINT|UINTEGER)$/.test(type)) return 'safe-integer'
  if (/^(REAL|FLOAT|DOUBLE)$/.test(type)) return 'float'
  return null
}

function excelCell(value: unknown, kind: ReturnType<typeof numericType>): unknown {
  if (value === null || value === undefined) return null
  if (kind === 'exact') return String(value)
  if (kind === 'safe-integer' && typeof value === 'string') {
    const numeric = Number(value)
    return Number.isSafeInteger(numeric) ? numeric : value
  }
  if (kind === 'float' && typeof value === 'string') {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? numeric : value
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

function safeSheetBase(value: string): string {
  const sanitized = value.replace(/[\\/*?:[\]]/g, '_').trim()
  return sanitized || '数据'
}

function sheetName(base: string, index: number): string {
  const suffix = index === 1 ? '' : `_${index}`
  return `${base.slice(0, Math.max(1, 31 - suffix.length))}${suffix}`
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const source = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
  const digest = await crypto.subtle.digest('SHA-256', source)
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')
}

// Find the last non-blank record without decoding and retaining the whole file.
// The digest covers the original bytes, including blank records and CRLF.
function completionRecord(bytes: Uint8Array, decoder: TextDecoder) {
  for (let end = bytes.length; end > 0;) {
    const start = bytes.lastIndexOf(10, end - 1) + 1
    const text = decoder.decode(bytes.subarray(start, end))
    if (text.trim()) return { start, text }
    end = start - 1
  }
  throw new Error('导出文件结构不完整')
}

function* records(bytes: Uint8Array, decoder: TextDecoder) {
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start)
    const end = newline < 0 ? bytes.length : newline
    const line = decoder.decode(bytes.subarray(start, end))
    if (line.trim()) yield line
    start = end + 1
  }
}

function appendSheet(workbook: ReturnType<typeof XLSX.utils.book_new>, sheet: ReturnType<typeof XLSX.utils.aoa_to_sheet>, title: string) {
  const base = safeSheetBase(title).replace(/[\x00-\x1f]|^'|'$/g, '_')
  const used = new Set(workbook.SheetNames.map((n: string) => n.toLowerCase()))
  let index = 0
  let name: string
  do {
    name = sheetName(base, ++index).replace(/'$/, '_')
  } while (used.has(name.toLowerCase()))
  XLSX.utils.book_append_sheet(workbook, sheet, name)
}

async function appendReport(
  workbook: ReturnType<typeof XLSX.utils.book_new>,
  bytes: Uint8Array,
  tableName: string,
  options: ExportWorkbookOptions = {},
) {
  if (!bytes.length) throw new Error('导出文件为空')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const footerLine = completionRecord(bytes, decoder)
  const content = bytes.subarray(0, footerLine.start)
  const lines = records(content, decoder)
  const header = lines.next()
  if (header.done) throw new Error('导出文件结构不完整')
  const footer = losslessJson(footerLine.text) as ExportComplete
  if (footer.type !== 'complete' || footer.complete !== true || !footer.sha256) throw new Error('导出文件缺少完成标记')
  const actualHash = await sha256(content)
  if (actualHash.toLocaleLowerCase() !== footer.sha256.toLocaleLowerCase()) throw new Error('导出文件完整性校验失败')

  const schema = JSON.parse(header.value) as ExportSchema
  if (schema.type !== 'schema' || !Array.isArray(schema.fields) || !schema.fields.length) throw new Error('导出文件缺少字段结构')
  const fields = schema.fields
  const kinds = fields.map(field => numericType(field.dataType))
  const requested = Math.trunc(options.maxRowsPerSheet ?? EXCEL_MAX_DATA_ROWS)
  const maxRows = Math.min(EXCEL_MAX_DATA_ROWS, Math.max(1, requested || 1))
  const names = fields.map(field => field.name)
  let sheet = XLSX.utils.aoa_to_sheet([names], { dense: true })
  let widths = names.map(name => name.length + 2)
  let sheetRows = 0
  let rowCount = 0
  let sheetCount = 0

  const flush = () => {
    sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ r: 0, c: 0 }, { r: sheetRows, c: fields.length - 1 }) }
    sheet['!cols'] = widths.map(width => ({ wch: Math.min(42, Math.max(10, width)) }))
    appendSheet(workbook, sheet, tableName)
    sheetCount++
  }

  for (const line of lines) {
    const chunk = losslessJson(line) as ExportChunk
    if (chunk.type !== 'chunk' || !Array.isArray(chunk.rows)) throw new Error('导出文件包含无效数据块')
    for (let start = 0; start < chunk.rows.length;) {
      if (sheetRows === maxRows) {
        flush()
        sheet = XLSX.utils.aoa_to_sheet([names], { dense: true })
        widths = names.map(name => name.length + 2)
        sheetRows = 0
      }
      const end = Math.min(chunk.rows.length, start + maxRows - sheetRows)
      const rows = start === 0 && end === chunk.rows.length ? chunk.rows : chunk.rows.slice(start, end)
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (!Array.isArray(row) || row.length !== fields.length) throw new Error('导出数据与字段结构不一致')
        for (let c = 0; c < row.length; c++) {
          row[c] = excelCell(row[c], kinds[c])
          if (sheetRows + i < 200) widths[c] = Math.max(widths[c], String(row[c] ?? '').length + 2)
        }
      }
      XLSX.utils.sheet_add_aoa(sheet, rows, { origin: sheetRows + 1 })
      rowCount += rows.length
      sheetRows += rows.length
      start = end
    }
  }
  flush()

  let expectedRows: bigint
  try {
    expectedRows = BigInt(footer.totalRows)
  } catch {
    throw new Error('导出文件行数无效')
  }
  if (expectedRows !== BigInt(rowCount)) throw new Error('导出文件行数校验失败')

  return { fields, rowCount, sheetCount }
}

export type ExportSheet = { name: string; bytes: Uint8Array } | { name: string; cells: unknown[][] }

export async function batchWorkbook(sheets: ExportSheet[], maxRows: number, stamp?: ExportStamp): Promise<Uint8Array> {
  const workbook = XLSX.utils.book_new()
  let total = 0
  for (const sheet of sheets) {
    try {
      if ('cells' in sheet) {
        total += Math.max(0, sheet.cells.length - 1)
        const page = XLSX.utils.aoa_to_sheet(sheet.cells, { dense: true })
        appendSheet(workbook, page, sheet.name)
        continue
      }
      const stats = await appendReport(workbook, sheet.bytes, sheet.name)
      total += stats.rowCount
      if (stats.rowCount > maxRows) throw new Error('服务端返回的数据超过所选行数上限，请更新服务端')
    } catch (cause) {
      throw new Error(sheet.name + '：' + (cause instanceof Error ? cause.message : '数据转换失败'))
    }
  }
  return stamp ? secureWorkbook(workbook, stamp, total) : writeWorkbook(workbook)
}

export async function exportNdjsonToXlsx(bytes: Uint8Array, tableName: string, options: ExportWorkbookOptions = {}): Promise<ExportWorkbook> {
  const workbook = XLSX.utils.book_new()
  const stats = await appendReport(workbook, bytes, tableName, options)
  return { bytes: options.stamp ? secureWorkbook(workbook, options.stamp, stats.rowCount) : writeWorkbook(workbook), ...stats }
}

function writeWorkbook(workbook: ReturnType<typeof XLSX.utils.book_new>): Uint8Array {
  // SheetJS's array mode round-trips through a binary string. Buffer mode
  // writes directly to Uint8Array in the WebView and Buffer in Node.
  const output = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer', compression: true })
  return output instanceof Uint8Array ? output : new Uint8Array(output)
}
