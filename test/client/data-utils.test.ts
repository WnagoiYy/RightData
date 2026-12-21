import assert from 'node:assert/strict'
import test from 'node:test'
import * as XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'
import { openImportWorkbook } from '../../client/src/features/data/import-workbook.ts'
import {
  createImportCsv,
  hasPermission,
  importTargetNames,
  normalizeParsedRows,
  parseJobProgress,
  settleOperation,
  stableOperation,
  stableRowFilter,
} from '../../client/src/features/data/data-utils.ts'
import type { DataField, ImportMapping } from '../../client/src/features/data/types.ts'

test('permission helper defers to server when permissions are unavailable', () => {
  assert.equal(hasPermission(undefined, 'data.read'), true)
  assert.equal(hasPermission([], 'data.read'), false)
  assert.equal(hasPermission(['*'], 'schema.manage'), true)
  assert.equal(hasPermission(['data.read'], 'data.read'), true)
})

test('parsed rows reject invalid headers and infer common types', () => {
  const parsed = normalizeParsedRows('sales.xlsx', 'Sheet1', [
    ['id', 'amount', 'active', 'day'],
    [1, 12.5, true, '2026-10-23'],
    [2, 9.2, false, '2026-10-24'],
  ])
  assert.deepEqual(parsed.headers, ['id', 'amount', 'active', 'day'])
  assert.deepEqual(parsed.inferredTypes, ['BIGINT', 'DOUBLE', 'BOOLEAN', 'DATE'])
  assert.throws(() => normalizeParsedRows('bad.csv', 'Sheet1', [['id', 'ID'], [1, 2]]), /表头不能重复/)
})

for (const bookType of ['xls', 'xlsx'] as const) {
  test(bookType + ' preserves Excel dates in preview, type inference and import CSV', async () => {
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([
      ['数据日期', '办理时间', '编号', '午夜', '毫秒'],
      [46290, 46290 + 48062 / 86400, 46290, 46290, 46290 + 0.123 / 86400],
      [46289, null, 123, null, null],
    ])
    sheet.A2.z = sheet.A3.z = 'yyyy-mm-dd'
    sheet.B2.z = sheet.D2.z = 'yyyy-mm-dd hh:mm:ss'
    sheet.E2.z = 'yyyy-mm-dd hh:mm:ss.000'
    XLSX.utils.book_append_sheet(book, sheet, '历史办理清单')
    const source = new File([XLSX.write(book, { bookType, type: 'array' })], 'data.' + bookType)
    const parsed = (await openImportWorkbook(source)).readSheet('历史办理清单')
    assert.deepEqual(parsed.inferredTypes, ['DATE', 'TIMESTAMP', 'BIGINT', 'TIMESTAMP', 'TIMESTAMP'])
    assert.deepEqual(parsed.rows[0], ['2026-09-25', '2026-09-25 13:21:02', 46290, '2026-09-25 00:00:00', '2026-09-25 00:00:00.123'])
    const csv = createImportCsv(parsed, parsed.headers.map((source, i) => ({
      source, target: source, included: true, dataType: parsed.inferredTypes[i],
    })))
    assert.equal((await csv.text()).split('\n')[1], '2026-09-25,2026-09-25 13:21:02,46290,2026-09-25 00:00:00,2026-09-25 00:00:00.123')
  })
}

test('Excel 1904 workbooks use their own date origin', async () => {
  const book = XLSX.utils.book_new()
  book.Workbook = { WBProps: { date1904: true } }
  const sheet = XLSX.utils.aoa_to_sheet([['日期'], [46290 - 1462]])
  sheet.A2.z = 'yyyy-mm-dd'
  XLSX.utils.book_append_sheet(book, sheet, 'dates')
  const source = new File([XLSX.write(book, { bookType: 'xlsx', type: 'array' })], 'dates.xlsx')
  const parsed = (await openImportWorkbook(source)).readSheet('dates')
  assert.deepEqual(parsed.rows, [['2026-09-25']])
})

test('times beyond the first 200 dates still require a timestamp', () => {
  const parsed = normalizeParsedRows('dates.xlsx', 'Sheet1', [
    ['day'], ...Array.from({ length: 200 }, () => ['2026-09-25']), ['2026-09-25 13:21:02'],
  ])
  assert.deepEqual(parsed.inferredTypes, ['TIMESTAMP'])
})

test('date objects do not become numeric timestamps or shift to UTC', () => {
  const parsed = normalizeParsedRows('dates.xlsx', 'Sheet1', [
    ['day', 'time'], [new Date(2026, 8, 25), new Date(2026, 8, 25, 13, 21, 2)],
    [null, '2026-09-24'],
  ])
  assert.deepEqual(parsed.inferredTypes, ['DATE', 'TIMESTAMP'])
  assert.deepEqual(parsed.rows[0], ['2026-09-25', '2026-09-25 13:21:02'])
})

test('record writes use primary key or a single unique field', () => {
  const fields: DataField[] = [
    { name: 'tenant', dataType: 'VARCHAR', nullable: false, primaryKey: true, ordinal: 1 },
    { name: 'id', dataType: 'BIGINT', nullable: false, primaryKey: true, ordinal: 2 },
    { name: 'email', dataType: 'VARCHAR', nullable: false, unique: true, ordinal: 3 },
  ]
  assert.deepEqual(stableRowFilter({ tenant: 'gz', id: '7', email: 'a@example.test' }, fields), {
    logic: 'and',
    rules: [
      { field: 'tenant', op: 'eq', value: 'gz' },
      { field: 'id', op: 'eq', value: '7' },
    ],
  })
  assert.equal(stableRowFilter({ tenant: 'gz' }, fields), undefined)
})

test('strict import CSV preserves column mapping, nulls and quoting', async () => {
  const parsed = normalizeParsedRows('source.xlsx', 'Sheet1', [
    ['source_name', 'amount', 'note'],
    ['a,b', null, '\\N'],
    ['"quoted"', 12.5, ''],
  ])
  const mappings: ImportMapping[] = [
    { source: 'source_name', target: 'name', dataType: 'VARCHAR', included: true },
    { source: 'amount', target: 'amount', dataType: 'DOUBLE', included: true },
    { source: 'note', target: 'note', dataType: 'VARCHAR', included: true },
  ]
  const file = createImportCsv(parsed, mappings)
  const text = await file.text()
  assert.equal(file.name, 'source.csv')
  assert.equal(text, 'name,amount,note\n"a,b",\\N,"\\N"\n"""quoted""",12.5,')
  assert.equal(text.includes('\r'), false)

  const parsedCells = text.split('\n').map((line) => {
    const cells: Array<{ value: string | null; quoted: boolean }> = []
    let value = ''
    let quoted = false
    let inQuotes = false
    for (let index = 0; index <= line.length; index += 1) {
      const character = line[index]
      if (inQuotes && character === '"' && line[index + 1] === '"') {
        value += '"'
        index += 1
      } else if (character === '"') {
        inQuotes = !inQuotes
        quoted = true
      } else if ((character === ',' && !inQuotes) || index === line.length) {
        cells.push({ value: !quoted && value === '\\N' ? null : value, quoted })
        value = ''
        quoted = false
      } else {
        value += character
      }
    }
    return cells
  })
  assert.deepEqual(parsedCells[1], [
    { value: 'a,b', quoted: true },
    { value: null, quoted: false },
    { value: '\\N', quoted: true },
  ])
  assert.deepEqual(parsedCells[2][2], { value: '', quoted: false })
})

test('import CSV preserves UTF-8 and logical records at part boundaries', async () => {
  const large = '一'.repeat(256 * 1024)
  const mappings = [{ source: 'x', target: '名称', dataType: 'VARCHAR', included: true }]
  for (const tail of [[], ['另,一行', '含\n换行', large]]) {
    const parsed = normalizeParsedRows('a.xlsx', 's', [['x'], [large], ...tail.map(value => [value])])
    const csv = await createImportCsv(parsed, mappings).text()
    assert.equal(csv, '名称\n' + large + (tail.length ? '\n"另,一行"\n"含\n换行"\n' + large : ''))
  }
})

test('pending writes reuse their idempotency key for a stable snapshot', () => {
  const first = stableOperation('test-record', { table: 'orders', values: { b: 2, a: 1 } })
  const retry = stableOperation('test-record', { values: { a: 1, b: 2 }, table: 'orders' })
  assert.equal(retry.key, first.key)
  settleOperation(first)
  const nextWrite = stableOperation('test-record', { table: 'orders', values: { a: 1, b: 2 } })
  assert.notEqual(nextWrite.key, first.key)
  settleOperation(nextWrite)
})

test('job progress accepts server objects and encoded JSON', () => {
  assert.deepEqual(parseJobProgress({ phase: 'complete', percent: 100 }), { phase: 'complete', percent: 100 })
  assert.deepEqual(parseJobProgress('{"phase":"running"}'), { phase: 'running', percent: undefined })
})

test('紧凑日期按实际目标类型写入，编号、月份与原值保留', async () => {
  const parsed = normalizeParsedRows('dates.csv', 'sheet', [
    ['op_time', '创建时间', '日期', '订单编号', 'user_id', '月份', '编号', '普通数字'],
    [20240229, '20261220153045', '2026/12/20', 20261220, '20261220', 202612, '00123', 12345678],
    [null, '2026-12-20 11:22:33', '', 20261221, '20261221', 202612, '00012', 12345679],
  ])
  assert.deepEqual(parsed.inferredTypes, ['DATE', 'TIMESTAMP', 'DATE', 'BIGINT', 'BIGINT', 'BIGINT', 'VARCHAR', 'BIGINT'])
  const mappings = parsed.headers.map((source,i) => ({source,target:source,included:true,dataType:parsed.inferredTypes[i]}))
  const csv = await createImportCsv(parsed, mappings).text()
  assert.equal(csv.split('\n')[1], '2024-02-29,2026-12-20 15:30:45,2026-12-20,20261220,20261220,202612,00123,12345678')
  assert.ok(csv.split('\n')[2].startsWith('\\N,2026-12-20 11:22:33,\\N,'))
  mappings[0].dataType = 'BIGINT'
  mappings[1].dataType = 'VARCHAR'
  mappings[3].dataType = 'DATE'
  assert.ok((await createImportCsv(parsed, mappings).text()).includes('20240229,20261220153045,2026-12-20,2026-12-20,'))
})

test('整批日期校验覆盖抽样之外的错误与时间', () => {
  const mixed = normalizeParsedRows('mixed.csv','s', [['op_time'], [20261220], [20260230]])
  assert.deepEqual(mixed.inferredTypes, ['DATE'])
  assert.throws(() => createImportCsv(mixed,[{source:'op_time',target:'op_time',included:true,dataType:'DATE'}]), /无效日期.*20260230/)
  const parsed = normalizeParsedRows('bad.csv','s', [['时间'], ...Array.from({length:200}, () => [20261220]), [20261220120000], [20260229], [20261220240000]])
  assert.deepEqual(parsed.inferredTypes, ['TIMESTAMP'])
  assert.throws(() => createImportCsv(parsed,[{source:'时间',target:'入库时间',included:true,dataType:'TIMESTAMP'}]), /入库时间.*2 个无效日期.*20260229/)
})

test('历史日报按非空样本识别数值，空字符串仅在数值列写为 NULL', async () => {
  const parsed = normalizeParsedRows('日报.xlsx','s', [
    ['客户数（含PLUS）','备注','金额','省份'], ...Array.from({length:1924}, () => ['', '', '', '贵州']), [0,'原文',1.5,'贵州'],
  ])
  assert.deepEqual(parsed.inferredTypes, ['BIGINT','VARCHAR','DOUBLE','VARCHAR'])
  const names = importTargetNames(parsed.headers)
  assert.deepEqual(names, ['客户数_含PLUS','备注','金额','省份'])
  assert.deepEqual(importTargetNames(['数（甲）','数_甲','数(甲)']), ['数_甲_2','数_甲','数_甲_3'])
  const csv = await createImportCsv(parsed,parsed.headers.map((source,i) => ({
    source, target:names[i], dataType:parsed.inferredTypes[i], included:true,
  }))).text()
  assert.equal(csv.split('\n')[1], '\\N,,\\N,贵州')
  assert.ok(csv.endsWith('0,原文,1.5,贵州'))
})

test('数字开头的目标字段只加下划线，已有同名字段优先保留', () => {
  assert.deepEqual(importTargetNames(['2026年收入', '123']), ['_2026年收入', '_123'])
  assert.deepEqual(importTargetNames(['2026年收入', '_2026年收入']), ['_2026年收入_2', '_2026年收入'])
})
