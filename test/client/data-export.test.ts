import assert from 'node:assert/strict'
import test from 'node:test'
import * as XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'
import { batchWorkbook, exportNdjsonToXlsx } from '../../client/src/features/data/export-utils.ts'

async function fixture(corrupt = false, note = '精确'): Promise<Uint8Array> {
  const prefix = [
    JSON.stringify({ type: 'schema', fields: [
      { name: 'id', dataType: 'BIGINT', nullable: false, ordinal: 1 },
      { name: 'amount', dataType: 'DECIMAL(24,4)', nullable: false, ordinal: 2 },
      { name: 'quantity', dataType: 'INTEGER', nullable: false, ordinal: 3 },
      { name: 'ratio', dataType: 'DOUBLE', nullable: false, ordinal: 4 },
      { name: 'note', dataType: 'VARCHAR', nullable: true, ordinal: 5 },
    ] }),
    `{"type":"chunk","sequence":0,"rows":[[9007199254740993,12345678901234567890.1234,42,1.25e-1,${JSON.stringify(note)}],["-9007199254740994","0.0100",7,1.5,null]]}`,
  ].join('\n') + '\n'
  const encoded = new TextEncoder().encode(prefix)
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  const hash = Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')
  const badHash = `${hash[0] === '0' ? '1' : '0'}${hash.slice(1)}`
  const footer = JSON.stringify({ type: 'complete', complete: true, totalRows: 2, sha256: corrupt ? badHash : hash })
  return new TextEncoder().encode(`${prefix}${footer}\n`)
}

test('NDJSON export becomes a lossless multi-sheet workbook', async () => {
  const result = await exportNdjsonToXlsx(await fixture(), '精确值/导出', { maxRowsPerSheet: 1 })
  assert.equal(result.rowCount, 2)
  assert.equal(result.sheetCount, 2)

  const workbook = XLSX.read(result.bytes, { type: 'array', raw: true })
  assert.deepEqual(workbook.SheetNames, ['精确值_导出', '精确值_导出_2'])
  const first = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, raw: true, defval: null }) as unknown[][]
  const second = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[1]], { header: 1, raw: true, defval: null }) as unknown[][]
  assert.deepEqual(first[1], ['9007199254740993', '12345678901234567890.1234', 42, 0.125, '精确'])
  assert.deepEqual(second[1], ['-9007199254740994', '0.0100', 7, 1.5, null])
})

test('NDJSON export rejects a mismatched artifact digest', async () => {
  const bytes = await fixture(true)
  await assert.rejects(() => exportNdjsonToXlsx(bytes, 'invalid'), /完整性校验失败/)
})

test('Excel preserves digits inside quoted text, backslashes and literal quotes', async () => {
  const note = '第 123 行 "1.25e-1" 路径 \\2026\\ "9007199254740993"'
  const result = await exportNdjsonToXlsx(await fixture(false, note), '转义')
  const workbook = XLSX.read(result.bytes, { type: 'array', raw: true })
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  assert.equal(sheet.E2.v, note)
  assert.equal(sheet.D2.v, 0.125)
  assert.equal(sheet.C3.v, 7)
})

async function artifact(chunks: unknown[], totalRows: string | number) {
  const encoder = new TextEncoder()
  const schema = { type: 'schema', fields: [
    { name: '名称', dataType: 'VARCHAR', nullable: false, ordinal: 1 },
    { name: '序号', dataType: 'INTEGER', nullable: true, ordinal: 2 },
  ] }
  const prefix = '\r\n  \r\n' + [schema, ...chunks].map(item => JSON.stringify(item)).join('\r\n\r\n') + '\r\n'
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(prefix))
  const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase()
  const footer = JSON.stringify({ type: 'complete', complete: true, totalRows, sha256 })
  const record = encoder.encode(prefix + footer + '\r\n \r\n\r\n')
  const storage = new Uint8Array(record.length + 11).fill(0xff)
  storage.set(record, 7)
  return storage.subarray(7, 7 + record.length)
}

test('CRLF and nonzero byte offsets retain exact digests and split inside chunks without an extra sheet', async () => {
  const wide = '长'.repeat(70)
  const rows = [[wide, '1'], ['=1+1', '2'], ['后页', '3'], ['🙂', null]]
  const bytes = await artifact([
    { type: 'chunk', rows: rows.slice(0, 1) },
    { type: 'chunk', rows: [] },
    { type: 'chunk', rows: rows.slice(1) },
    { type: 'chunk', rows: [] },
  ], '4')
  const result = await exportNdjsonToXlsx(bytes, '表/1', { maxRowsPerSheet: 2 })
  const book = XLSX.read(result.bytes, { type: 'array', raw: true, cellStyles: true })
  assert.equal(result.rowCount, 4)
  assert.equal(result.sheetCount, 2)
  assert.deepEqual(book.SheetNames, ['表_1', '表_1_2'])
  const [first, last] = book.SheetNames.map(name => book.Sheets[name])
  assert.deepEqual(XLSX.utils.sheet_to_json(first, { header: 1, raw: true, defval: null }),
    [['名称', '序号'], [wide, 1], ['=1+1', 2]])
  assert.equal(first.A3.f, undefined)
  assert.deepEqual(XLSX.utils.sheet_to_json(last, { header: 1, raw: true, defval: null }),
    [['名称', '序号'], ['后页', 3], ['🙂', null]])
  assert.equal(first['!autofilter']?.ref, 'A1:B3')
  assert.equal(last['!autofilter']?.ref, 'A1:B3')
  assert.ok((first['!cols']?.[0].wch ?? 0) >= 41)
  assert.ok((last['!cols']?.[0].wch ?? Infinity) < 12)
})

test('header-only export keeps the schema and no data rows', async () => {
  const result = await exportNdjsonToXlsx(await artifact([], 0), '')
  assert.equal(result.rowCount, 0)
  assert.equal(result.sheetCount, 1)
  const book = XLSX.read(result.bytes, { type: 'array', raw: true })
  assert.deepEqual(book.SheetNames, ['数据'])
  assert.deepEqual(XLSX.utils.sheet_to_json(book.Sheets['数据'], { header: 1 }), [['名称', '序号']])
})

test('valid digests cannot hide malformed records, widths or total counts', async () => {
  const validChunk = { type: 'chunk', rows: [['甲', 1]] }
  await assert.rejects(exportNdjsonToXlsx(await artifact([{ type: 'chunk', rows: [['甲']] }], 1), '表'), /字段结构不一致/)
  await assert.rejects(exportNdjsonToXlsx(await artifact([{ type: 'complete' }], 0), '表'), /无效数据块/)
  await assert.rejects(exportNdjsonToXlsx(await artifact([validChunk], '2'), '表'), /行数校验失败/)
  await assert.rejects(exportNdjsonToXlsx(await artifact([validChunk], '1.2'), '表'), /行数无效/)
  await assert.rejects(exportNdjsonToXlsx(new TextEncoder().encode('\n \n'), '表'), /结构不完整/)
  await assert.rejects(exportNdjsonToXlsx(new Uint8Array(), '表'), /为空/)
})

test('批量工作簿保留十万行、空表和重名工作表，拒绝超限结果', async () => {
  const chunks = Array.from({length:100}, (_,i) => ({type:'chunk',rows:Array.from({length:1000},(_,j)=>['订单',i*1000+j])}))
  const large = await artifact(chunks,100000)
  const bytes = await batchWorkbook([{name:'汇总/A',bytes:large},{name:'汇总:a',bytes:await artifact([],0)}],100000)
  const book = XLSX.read(bytes,{type:'array',raw:true})
  assert.deepEqual(book.SheetNames,['汇总_A','汇总_a_2'])
  assert.equal(book.Sheets['汇总_A'].B100001.v,99999)
  assert.equal(book.Sheets['汇总_a_2']['!ref'],'A1:B1')
  await assert.rejects(batchWorkbook([{name:'明细',bytes:await fixture()}],1),/超过所选行数上限/)
})
test('security cover preserves split sheets and number formats, background and print identity', async () => {
  const stamp = { name: '张&三', actor: 'user', company: '某公司', position: '运营', source: '测试<表>', time: '2026-12-30 11:22:33', id: 'RD-9977c8a8-19c2-4ef4-8cde-c14d99336f93', png: new Uint8Array([137,80,78,71,13,10,26,10]) }
  const bytes = await fixture(false, '数据'.repeat(500))
  const output = await exportNdjsonToXlsx(bytes, "订单'A", { stamp, maxRowsPerSheet: 1 })
  const book = XLSX.read(output.bytes, {type:'array'})
  assert.deepEqual(book.SheetNames,['数据安全',"订单'A","订单'A_2"])
  const cover = book.Sheets['数据安全']
  assert.equal(cover.B3.v,stamp.name)
  assert.equal(cover.B7.v,stamp.source)
  assert.equal(cover.B8.v,'2 条')
  assert.equal(cover.B10.v,stamp.id)
  assert.equal(cover.A17.l.Target,"#'订单''A'!A1")
  assert.equal(book.Sheets["订单'A"].A2.v,'9007199254740993')
  assert.equal(book.Sheets["订单'A"].E2.v,'数据'.repeat(500))
  const zip = XLSX.CFB.read(output.bytes,{type:'buffer'})
  const get = (p:string) => new TextDecoder().decode(XLSX.CFB.find(zip,'/'+p).content)
  assert.doesNotMatch(get("xl/workbook.xml"), /<workbookProtection/ )
  for (let i=1;i<=3;i++){
    const xml = get('xl/worksheets/sheet'+i+'.xml')
    if (i === 1) {
      assert.match(xml, /<sheetProtection[^>]*sheet="1"/)
      assert.match(xml, /<sheetProtection[^>]*password="[0-9A-F]+"/i)
      assert.ok(xml.indexOf('<sheetProtection') < xml.indexOf('<mergeCells'))
    } else assert.doesNotMatch(xml, /<sheetProtection/)
    assert.ok(xml.includes(stamp.id))
    assert.ok(xml.includes('张&amp;&amp;三'))
    assert.ok(xml.includes('picture r:id="rIdBackground"'))
    assert.ok(get('xl/worksheets/_rels/sheet'+i+'.xml.rels').includes('../media/export.png'))
  }
  assert.equal(XLSX.CFB.find(zip,'/xl/media/export.png').content.length,stamp.png.length)
  const batch = XLSX.read(await batchWorkbook([{name:'数据安全',cells:[['标头'],[0],[false]]},{name:'明细',bytes}], 10, stamp),{type:'array'})
  assert.deepEqual(batch.SheetNames,['数据安全_2','数据安全','明细'])
  assert.equal(batch.Sheets['数据安全_2'].B8.v,'4 条')
  assert.equal(batch.Sheets['数据安全'].A3.v,false)
})
