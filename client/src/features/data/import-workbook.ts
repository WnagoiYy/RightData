import * as XLSX from 'xlsx/dist/xlsx.full.min.js'
import { normalizeParsedRows } from './data-utils'
import type { ParsedDataFile } from './types'

export type ParsedWorkbook = {
  file: File
  sheetNames: string[]
  readSheet: (name: string) => ParsedDataFile
}

// Excel serial dates represent wall-clock values. Convert them before sheet_to_json
// loses number formats, without passing through the machine's time zone.
function normalizeExcelDates(sheet: XLSX.WorkSheet, date1904: boolean) {
  const formats = new Map<string, 'date' | 'timestamp' | 'number'>()
  for (const row of sheet['!data'] ?? []) {
    if (!row) continue
    for (const cell of row) {
      if (cell?.t !== 'n' || typeof cell.v !== 'number' || !cell.z) continue
      const format = String(cell.z)
      let kind = formats.get(format)
      if (!kind) {
        const tokens = format.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '')
        kind = !XLSX.SSF.is_date(format) ? 'number' : /[hs]/i.test(tokens) ? 'timestamp' : 'date'
        formats.set(format, kind)
      }
      if (kind === 'number') continue
      const timestamp = kind === 'timestamp' || !Number.isInteger(cell.v)
      const value = XLSX.SSF.format(timestamp ? 'yyyy-mm-dd hh:mm:ss.000' : 'yyyy-mm-dd', cell.v, { date1904 })
      if (!value) continue
      cell.t = 's'
      // SheetJS also converts string cells back to dates if the format is retained.
      cell.z = 'General'
      cell.v = value.replace(/\.000$/, '')
    }
  }
}

export async function openImportWorkbook(file: File): Promise<ParsedWorkbook> {
  let source: ArrayBuffer | undefined = await file.arrayBuffer()
  const parsed = new Map<string, ParsedDataFile | Error>()

  // XLSX can skip every other sheet while still reporting all tab names.
  // Legacy XLS readers may return several sheets at once. Consume those once.
  function read(index: number) {
    if (!source) throw new Error('工作表不存在')
    const book = XLSX.read(source, { type: 'array', dense: true, sheets: index, raw: true, cellDates: false, cellNF: true, cellText: false, codepage: 65001 })
    for (const name of book.SheetNames) {
      const sheet = book.Sheets[name]
      if (!sheet || parsed.has(name)) continue
      try {
        normalizeExcelDates(sheet, book.Workbook?.WBProps?.date1904 === true)
        const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: false }) as unknown[][]
        delete book.Sheets[name]
        delete sheet['!data']
        parsed.set(name, normalizeParsedRows(file.name, name, matrix, true))
      } catch (error) {
        parsed.set(name, error instanceof Error ? error : new Error('读取工作表失败'))
      }
    }
    if (parsed.size === book.SheetNames.length) source = undefined
    return book.SheetNames
  }

  const sheetNames = read(0)
  if (!sheetNames.length) throw new Error('文件中没有可读取的工作表')
  return {
    file, sheetNames,
    readSheet(name) {
      const index = sheetNames.indexOf(name)
      if (index < 0) throw new Error('工作表不存在')
      if (!parsed.has(name)) read(index)
      const data = parsed.get(name)
      if (!data) throw new Error('读取工作表失败')
      if (data instanceof Error) throw data
      return data
    },
  }
}
