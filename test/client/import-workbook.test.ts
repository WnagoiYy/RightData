import assert from 'node:assert/strict'
import test from 'node:test'
import * as XLSX from '../../client/node_modules/xlsx/dist/xlsx.full.min.js'
import { openImportWorkbook } from '../../client/src/features/data/import-workbook.ts'

for (const bookType of ['xlsx', 'xls'] as const) {
  test(`${bookType} 切表保留日期、精确文本、空值和独立的字段映射`, async () => {
    const w = XLSX.utils.book_new()
    const date = new Date(2026, 6, 8)
    XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet([['无数据']]), '封面')
    XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet([
      ['编号', '日期', '备注'], ['9007199254740993', date, null], [], ['001', null, '0'],
    ]), '销售')
    XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet([['A', 'a'], [1, 2]]), '无效表')
    XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet([['数量'], [7]]), '库存')
    const file = new File([XLSX.write(w, { type: 'array', bookType })], '多工作表.' + bookType)
    const workbook = await openImportWorkbook(file)
    assert.deepEqual(workbook.sheetNames, ['封面', '销售', '无效表', '库存'])
    assert.throws(() => workbook.readSheet('封面'), /只有表头/)
    const sales = workbook.readSheet('销售')
    assert.deepEqual(sales.headers, ['编号', '日期', '备注'])
    assert.equal(sales.inferredTypes[1], 'DATE')
    assert.deepEqual(sales.rows, [['9007199254740993', '2026-07-08', null], ['001', null, '0']])
    assert.throws(() => workbook.readSheet('无效表'), /表头不能重复/)
    assert.deepEqual(workbook.readSheet('库存').rows, [[7]])
    assert.equal(workbook.readSheet('销售'), sales)
    assert.throws(() => workbook.readSheet('不存在'), /工作表不存在/)
  })
}

test('CSV 保留 UTF-8、引号、前导零和单元格内换行', async () => {
  const file = new File(['\ufeff编号,城市,说明\r\n00012,贵阳,"第一行\n第二行"\r\n'], '导入.csv')
  const workbook = await openImportWorkbook(file)
  assert.equal(workbook.sheetNames.length, 1)
  const data = workbook.readSheet(workbook.sheetNames[0])
  assert.deepEqual(data.headers, ['编号', '城市', '说明'])
  assert.deepEqual(data.rows, [['00012', '贵阳', '第一行\n第二行']])
})
