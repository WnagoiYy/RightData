// One run per process. Measure conversion before the independent read-back.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'
import { exportNdjsonToXlsx } from '../../client/src/features/data/export-utils.ts'

const count = Number(process.argv[2] ?? 50_000)
assert.ok(Number.isInteger(count) && count > 0 && count <= 100_000)
const fields = [
  ['编号', 'BIGINT'], ['金额', 'DECIMAL(24,4)'], ['分组', 'INTEGER'], ['比例', 'DOUBLE'],
  ['备注', 'VARCHAR'], ['有效', 'BOOLEAN'], ['日期', 'DATE'],
].map(([name, dataType], i) => ({ name, dataType, nullable: true, ordinal: i + 1 }))

function row(i: number) {
  return [String(9007199254740993n + BigInt(i)), String(i) + '.1200', String(i % 100), i / 4,
    i % 11 ? '第' + i + '条，华南 "A" \\ 123.456' : null, i % 2 === 0, '2026-12-12']
}

function fixture() {
  const blocks = [JSON.stringify({ type: 'schema', fields }) + '\n']
  for (let start = 0; start < count; start += 1000) {
    const rows = Array.from({ length: Math.min(1000, count - start) }, (_, i) => row(start + i))
    blocks.push(JSON.stringify({ type: 'chunk', sequence: start / 1000, rows }) + '\n')
  }
  const hash = createHash('sha256')
  for (const block of blocks) hash.update(block)
  blocks.push(JSON.stringify({ type: 'complete', complete: true, totalRows: count, sha256: hash.digest('hex') }) + '\n')
  return new TextEncoder().encode(blocks.join(''))
}

async function measure() {
  const bytes = fixture()
  global.gc?.()
  const before = process.memoryUsage().rss
  const start = performance.now()
  const result = await exportNdjsonToXlsx(bytes, '销售明细')
  const elapsedMs = +(performance.now() - start).toFixed(2)
  const peakKiB = process.resourceUsage().maxRSS
  const workbook = XLSX.read(result.bytes, { type: 'array', raw: true, dense: true })
  assert.deepEqual(workbook.SheetNames, ['销售明细'])
  assert.equal(result.rowCount, count)
  const sheet = workbook.Sheets['销售明细']
  assert.equal(sheet['!autofilter']?.ref, 'A1:G' + (count + 1))
  const data = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null }) as unknown[][]
  assert.equal(data.length, count + 1)
  assert.deepEqual(data[0], fields.map(field => field.name))
  for (let i = 0; i < count; i++) {
    const expected = row(i)
    expected[2] = i % 100
    assert.deepEqual(data[i + 1], expected)
  }
  console.log(JSON.stringify({ count, columns: fields.length, elapsedMs, peakKiB, beforeKiB: Math.round(before / 1024),
    inputBytes: bytes.length, outputBytes: result.bytes.length, verifiedCells: fields.length * count }))
}

measure().catch(error => { console.error(error); process.exitCode = 1 })
