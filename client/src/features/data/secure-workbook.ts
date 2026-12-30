import * as XLSX from 'xlsx/dist/xlsx.full.min.js'
import type { ExportStamp } from './export-stamp'

const xml = (s: string) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const encode = (s: string) => new TextEncoder().encode(s)
const decode = (b: Uint8Array) => new TextDecoder().decode(b)
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function cover(stamp: ExportStamp, total: number, first: string, style: number, protection: string) {
  const rows = [
    ['贵州权益数据平台  ·  数据安全与使用声明'],
    ['内部资料  ·  请勿外传'],
    ['导出人员', stamp.name], ['所属公司', stamp.company || '—'], ['所属岗位', stamp.position || '—'],
    ['导出时间', stamp.time], ['数据来源', stamp.source], ['数据条数', total.toLocaleString('zh-CN') + ' 条'],
    ['安全等级', '内部资料'], ['导出编号', stamp.id],
    ['数据使用规范'],
    ['1. 本文件仅限授权范围内的工作使用。'],
    ['2. 禁止通过未经批准的渠道传输、分享或发布。'],
    ['3. 涉及用户个人信息的数据应按规定进行脱敏处理。'],
    ['4. 使用完毕后请及时清理本地文件。'],
    ['5. 本文件带有唯一导出编号，可用于安全审计与追溯。'],
    ['点击查看业务数据  →'],
  ]
  const data = rows.map((row, i) => {
    const cells = row.map((value, col) => {
      const format = i === 0 ? 0 : i === 16 ? 4 : row.length === 2 ? 1 + col : i === 1 || i === 10 ? 1 : 3
      return `<c r="${col ? 'B' : 'A'}${i+1}" s="${style+format}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`
    }).join('')
    return `<row r="${i+1}" ht="${i === 0 ? 44 : i === 6 ? 42 : 26}" customHeight="1">${cells}</row>`
  }).join('')
  const merges = rows.flatMap((r,i) => r.length === 1 ? [`<mergeCell ref="A${i+1}:B${i+1}"/>`] : [])
  const location = xml("'" + first.replace(/'/g, "''") + "'!A1")
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews><cols><col min="1" max="1" width="19" customWidth="1"/><col min="2" max="2" width="66" customWidth="1"/></cols><sheetData>${data}</sheetData>${protection}<mergeCells count="${merges.length}">${merges.join('')}</mergeCells><hyperlinks><hyperlink ref="A17" location="${location}"/></hyperlinks></worksheet>`
}

function styles(input: string) {
  let result = input
  function append(tag: string, items: string[]) {
    const count = Number(result.match(new RegExp('<'+tag+' count="(\\d+)"'))?.[1])
    if (!Number.isInteger(count)) throw new Error('Excel 样式格式异常')
    result = result.replace(`<${tag} count="${count}"`, `<${tag} count="${count+items.length}"`).replace(`</${tag}>`, items.join('')+`</${tag}>`)
    return count
  }
  const font = append('fonts', ['10244A','264A82','344563','2466DA'].map((color,i) =>
    `<font>${i<2?'<b/>':''}<sz val="${i===0?16:11}"/><color rgb="FF${color}"/><name val="Microsoft YaHei"/></font>`))
  const fill = append('fills', ['E6EFFF','F5F8FF'].map(color => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`))
  const start = append('cellXfs', [[0,fill],[1,fill],[2,fill+1],[2,0],[3,fill+1]].map(([f,b]) =>
    `<xf numFmtId="0" fontId="${font+f}" fillId="${b}" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center" indent="1" wrapText="1"/></xf>`))
  return { result, start }
}

// Preserve the generated business cells verbatim, including exact numeric text.
// Only the short suffix after sheetData needs to be decoded on large sheets.
export function secureWorkbook(book: ReturnType<typeof XLSX.utils.book_new>, stamp: ExportStamp, total: number): Uint8Array {
  const first = book.SheetNames[0]
  if (!first) throw new Error('没有可导出的工作表')
  let title = '数据安全'
  for (let i=2; book.SheetNames.includes(title); i++) title = '数据安全_' + i
  book.Sheets[title] = XLSX.utils.aoa_to_sheet([['数据安全']])
  // Let SheetJS generate the protection record for the cover only.
  book.Sheets[title]['!protect'] = { password: crypto.randomUUID().slice(0, 15), objects: true, scenarios: true }
  book.SheetNames.unshift(title)
  const cfb = XLSX.CFB
  const zip = cfb.read(XLSX.write(book, { bookType:'xlsx', type:'buffer', compression:true }), { type:'buffer' })
  const get = (path:string): Uint8Array => cfb.find(zip, '/'+path).content
  const put = (path:string, value:string|Uint8Array) => cfb.utils.cfb_add(zip, '/'+path, typeof value==='string' ? encode(value) : value)
  const {result,start} = styles(decode(get('xl/styles.xml')))
  put('xl/styles.xml',result)
  const protection = decode(get('xl/worksheets/sheet1.xml')).match(/<sheetProtection\b[^>]*\/>/)?.[0]
  if (!protection) throw new Error('无法设置数据安全页保护')
  put('xl/worksheets/sheet1.xml',cover(stamp,total,first,start,protection))
  put('xl/media/export.png', stamp.png)
  const types = decode(get('[Content_Types].xml'))
  if (!types.includes('Extension="png"')) put('[Content_Types].xml',types.replace('</Types>','<Default Extension="png" ContentType="image/png"/></Types>'))
  const person = xml(stamp.name.slice(0,60).replace(/&/g,'&&').replace(/[\r\n]/g,' '))
  const print = `<headerFooter><oddHeader>&amp;L内部资料 · 请勿外传&amp;R导出人：${person}</oddHeader><oddFooter>&amp;L${stamp.id}&amp;C&amp;P / &amp;N&amp;R${stamp.time}</oddFooter></headerFooter>`
  for (let i=1;i<=book.SheetNames.length;i++) {
    const path = 'xl/worksheets/sheet'+i+'.xml'
    const bytes = get(path)
    const split = Math.max(0,bytes.length-1024)
    const tail = decode(bytes.subarray(split))
    const pos = tail.search(/<(?:ignoredErrors|\/worksheet)>/)
    if (pos<0) throw new Error('Excel 工作表格式异常')
    const offset = bytes.length-encode(tail.slice(pos)).length
    const suffix = encode(print + tail.slice(pos).replace('</worksheet>', '<picture r:id="rIdBackground"/></worksheet>'))
    const output = new Uint8Array(offset+suffix.length)
    output.set(bytes.subarray(0,offset))
    output.set(suffix,offset)
    put(path,output)
    put(`xl/worksheets/_rels/sheet${i}.xml.rels`,`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdBackground" Type="${rel}/image" Target="../media/export.png"/></Relationships>`)
  }
  return new Uint8Array(cfb.write(zip,{type:'buffer',fileType:'zip',compression:true}))
}
