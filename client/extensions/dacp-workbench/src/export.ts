import ExcelJS from 'exceljs';
import type {QueryTable} from './types';
export const escapeHtml=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const cell=(s:string|null)=>s==null?'':/[\t\r\n"]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
export function toTsv(table:QueryTable,headers:boolean,onlyHeaders=false){
  return [...(headers?[table.columns]:[]),...(onlyHeaders?[]:table.rows)].map(r=>r.map(cell).join('\t')).join('\r\n');
}
export function toHtml(table:QueryTable,headers:boolean,onlyHeaders=false){
  const rows=[...(headers?[table.columns]:[]),...(onlyHeaders?[]:table.rows)];
  return '<table>'+rows.map(r=>'<tr>'+r.map(v=>`<td style="mso-number-format:'\\@'">${escapeHtml(v??'')}</td>`).join('')+'</tr>').join('')+'</table>';
}
export function downloadBlob(data:BlobPart,type:string,name:string){
  const blob=new Blob([data],{type}),url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=name.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_');a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
export async function buildXlsx(table:QueryTable){
  if(table.rows.length>1048575||table.columns.length>16384)throw new Error('结果超出 Excel 工作表容量');
  if([...table.columns,...table.rows.flat()].some(v=>v!=null&&v.length>32767))throw new Error('存在超过 Excel 32767 字符上限的单元格，未生成截断文件');
  const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet('查询结果');
  workbook.creator='DACP SQL 工作台';
  sheet.addRow(table.columns);for(const row of table.rows)sheet.addRow(row);
  sheet.views=[{state:'frozen',ySplit:1}];
  if(table.columns.length)sheet.autoFilter={from:{row:1,column:1},to:{row:table.rows.length+1,column:table.columns.length}};
  sheet.getRow(1).font={bold:true,color:{argb:'FF31445B'}};
  sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFEFF5FC'}};
  sheet.columns.forEach((col,i)=>{col.width=Math.min(48,Math.max(12,(table.columns[i]?.length||0)*2+4));col.numFmt='@';});
  return workbook.xlsx.writeBuffer();
}
export function copyTable(table:QueryTable,headers:boolean,onlyHeaders=false){
  const plain=toTsv(table,headers,onlyHeaders),html=toHtml(table,headers,onlyHeaders);
  const prior=document.activeElement as HTMLElement|null,area=document.createElement('textarea');
  area.value=plain;area.style.cssText='position:fixed;left:-10000px;top:0';document.body.append(area);area.select();
  const onCopy=(event:ClipboardEvent)=>{event.clipboardData?.setData('text/plain',plain);event.clipboardData?.setData('text/html',html);event.preventDefault();};
  document.addEventListener('copy',onCopy,true);
  try{if(!document.execCommand('copy'))throw new Error('复制失败，请允许扩展写入剪贴板');}
  finally{document.removeEventListener('copy',onCopy,true);area.remove();prior?.focus();}
}
export function copyText(text:string){
  const prior=document.activeElement as HTMLElement|null,area=document.createElement('textarea');
  area.value=text;area.style.cssText='position:fixed;left:-10000px;top:0';document.body.append(area);area.select();
  const onCopy=(e:ClipboardEvent)=>{e.clipboardData?.setData('text/plain',text);e.preventDefault();};
  document.addEventListener('copy',onCopy,true);
  try{if(!document.execCommand('copy'))throw new Error('复制失败，请允许扩展写入剪贴板');}
  finally{document.removeEventListener('copy',onCopy,true);area.remove();prior?.focus();}
}
