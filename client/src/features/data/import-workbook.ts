import * as XLSX from 'xlsx/dist/xlsx.full.min.js'
import { normalizeParsedRows } from './data-utils'
import type { ParsedDataFile } from './types'

export type ParsedWorkbook = {
  file: File
  sheetNames: string[]
  readSheet: (name: string) => ParsedDataFile
}

export async function openImportWorkbook(file: File): Promise<ParsedWorkbook> {
  let source: ArrayBuffer | undefined = await file.arrayBuffer()
  const parsed = new Map<string, ParsedDataFile | Error>()

  // XLSX can skip every other sheet while still reporting all tab names.
  // Legacy XLS readers may return several sheets at once. Consume those once.
  function read(index: number) {
    if (!source) throw new Error('工作表不存在')
    const book = XLSX.read(source, { type: 'array', dense: true, sheets: index, raw: true, cellDates: true, codepage: 65001 })
    for (const name of book.SheetNames) {
      const sheet = book.Sheets[name]
      if (!sheet || parsed.has(name)) continue
      try {
        const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: false }) as unknown[][]
        parsed.set(name, normalizeParsedRows(file.name, name, matrix))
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
