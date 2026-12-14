// Run both readers against the same generated XLSX in separate processes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import * as XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'
import { normalizeParsedRows } from '../../client/src/features/data/data-utils.ts'
import { openImportWorkbook } from '../../client/src/features/data/import-workbook.ts'

function generate(path: string, count: number, length: number) {
  const book = XLSX.utils.book_new()
  for (let index = 0; index < count; index++) {
    const rows = Array.from({ length }, (_, i) => [String(9007199254740993n + BigInt(i)), index, i, i % 2 === 0, i / 4, '华南' + i, null])
    const sheet = XLSX.utils.aoa_to_sheet([['编号', '表号', '行号', '有效', '比例', '地区', '空值'], ...rows], { dense: true })
    XLSX.utils.book_append_sheet(book, sheet, '月报' + (index + 1))
  }
  writeFileSync(path, XLSX.write(book, { bookType: 'xlsx', compression: true, type: 'buffer' }), { flag: 'wx' })
}

async function original(file: File) {
  const source = XLSX.read(await file.arrayBuffer(), { type: 'array', raw: true, cellDates: true, codepage: 65001 })
  const sheets = new Map<string, unknown[][]>()
  for (const name of source.SheetNames) {
    sheets.set(name, XLSX.utils.sheet_to_json(source.Sheets[name], { header: 1, raw: true, defval: null, blankrows: false }))
  }
  return { sheetNames: source.SheetNames, readSheet: (name: string) => normalizeParsedRows(file.name, name, sheets.get(name)!) }
}

async function measure(mode: string, path: string, count: number, length: number) {
  const file = new File([readFileSync(path)], '月报.xlsx')
  global.gc?.()
  const start = performance.now()
  const workbook = await (mode === 'before' ? original(file) : openImportWorkbook(file))
  const first = workbook.readSheet(workbook.sheetNames[0])
  const displayed = performance.now()
  const firstPeakKiB = process.resourceUsage().maxRSS
  const last = workbook.readSheet(workbook.sheetNames[count - 1])
  const switched = performance.now()
  const again = workbook.readSheet(workbook.sheetNames[0])
  const end = performance.now()
  const peakKiB = process.resourceUsage().maxRSS
  assert.equal(workbook.sheetNames.length, count)
  for (const [tab, index] of [[first, 0], [last, count - 1], [again, 0]] as const) {
    assert.equal(tab.rows.length, length)
    for (let i = 0; i < length; i++) {
      assert.deepEqual(tab.rows[i], [String(9007199254740993n + BigInt(i)), index, i, i % 2 === 0, i / 4, '华南' + i, null])
    }
  }
  console.log(JSON.stringify({ mode, count, length, bytes: file.size, firstPeakKiB, peakKiB,
    firstMs: +(displayed - start).toFixed(2), switchMs: +(switched - displayed).toFixed(2),
    returnMs: +(end - switched).toFixed(2), combinedMs: +(end - start).toFixed(2) }))
}

if (process.argv[2]) {
  measure(process.argv[2], process.argv[3], Number(process.argv[4]), Number(process.argv[5]))
    .catch(error => { console.error(error); process.exitCode = 1 })
} else {
  const runtime = resolve(dirname(process.argv[1]), '..', 'runtime')
  const dir = mkdtempSync(join(runtime, 'import-capacity-'))
  try {
    for (const [count, length] of [[1, 20000], [24, 2000]]) {
      const file = join(dir, 'sheets.xlsx')
      try {
        generate(file, count, length)
        for (const mode of ['before', 'after', 'after', 'before']) {
          execFileSync(process.execPath, [...process.execArgv, process.argv[1], mode, file, String(count), String(length)],
            { stdio: 'inherit', windowsHide: true })
        }
      } finally {
        unlinkSync(file)
      }
    }
  } finally {
    rmdirSync(dir)
  }
}
