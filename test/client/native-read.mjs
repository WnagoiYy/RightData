// Run with Node after installing the client dependencies. Only generates synthetic inputs and SQL.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const XLSX = createRequire(import.meta.url)('../../client/node_modules/xlsx/dist/xlsx.full.min.js')
const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))
mkdirSync(runtime, { recursive: true })
const dir = mkdtempSync(join(runtime, 'native-read-'))
const write = (name, data) => writeFileSync(join(dir, name), data)
function workbook(rows, name, formats, cover = false) {
  const book = XLSX.utils.book_new()
  if (cover) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['other'], ['first']]), '首页')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), cover ? '明细' : '数据')
  for (const bookType of formats) {
    write(name + '.' + bookType, XLSX.write(book, { type: 'buffer', bookType, compression: !cover }))
  }
}

workbook([[], [], ['id', 'amount', 'date'], ['0012', 1.25, new Date('2025-01-02T00:00:00Z')],
  [], ['0013', '尾行', new Date('2025-01-03T00:00:00Z')]], 'sample', ['xlsx', 'xls'], true)
const records = ['{"id":9007199254740993,"amount":123456789012345678.123456789}', '{"id":2,"amount":1.20,"more":true}']
write('sample.json', '[' + records.join(',') + ']')
write('sample.ndjson', records.join('\n'))
write('sample.csv', 'id,txt\n001,\\N\n002,"\\N"\n003,\n004,"a,b"')

const rows = Array.from({ length: 50000 }, (_, i) =>
  [String(i + 1).padStart(8, '0'), '城市' + i % 40, i % 9000, '备注' + i % 700])
const matrix = [['id', 'city', 'qty', 'note'], ...rows]
workbook(matrix, 'large', ['xlsx'])
write('large.csv', matrix.map(row => row.join(',')).join('\n'))
write('large.json', JSON.stringify(rows.map(([id, city, qty, note]) => ({ id, city, qty, note }))))

const setup = `SET threads=2;
SET memory_limit='256MB';
SET autoinstall_known_extensions=false;
SET autoload_known_extensions=false;
SELECT version();
PRAGMA platform;
SELECT extension_name,loaded,installed,install_mode FROM duckdb_extensions() WHERE extension_name IN ('excel','json');
LOAD './excel.duckdb_extension';
`
// Run separately from the benchmark. The XLS read and the final unlisted file read should fail.
write('check.sql', setup + String.raw`SELECT function_name FROM duckdb_functions() WHERE function_name LIKE '%xlsx%' OR function_name LIKE 'excel%' ORDER BY 1;
SELECT * FROM read_xlsx('sample.xlsx',sheet='明细');
SELECT * FROM read_xlsx('sample.xlsx',sheet='明细',range='A3:C6',header=true,all_varchar=true,stop_at_empty=false,ignore_errors=false);
SELECT * FROM read_json('sample.json');
SELECT * FROM read_json('sample.ndjson');
SELECT json_extract_string(json,'$.id'),json_extract_string(json,'$.amount') FROM read_json_objects('sample.json',format='auto');
SELECT * FROM read_csv('sample.csv',auto_detect=false,columns={'id':'VARCHAR','txt':'VARCHAR'},header=true,delim=',',quote='"',escape='"',nullstr='\N',allow_quoted_nulls=false,parallel=false);
SELECT * FROM read_json('sample.json',columns={id:'VARCHAR',amount:'VARCHAR'});
SELECT * FROM read_json('sample.json',columns={id:'BIGINT',amount:'DECIMAL(38,9)'});
SELECT CAST(json AS VARCHAR) FROM read_json_objects('sample.json',format='auto');
SELECT * FROM read_xlsx('sample.xls');
SET allowed_paths=['./sample.csv'];
SET enable_external_access=false;
SELECT count(*) FROM read_csv('./sample.csv');
SELECT count(*) FROM read_xlsx('sample.xlsx');
`)

const readers = [
  String.raw`read_csv('large.csv',auto_detect=false,columns={'id':'VARCHAR','city':'VARCHAR','qty':'VARCHAR','note':'VARCHAR'},header=true,delim=',',quote='"',escape='"',nullstr='\N',allow_quoted_nulls=false,parallel=false)`,
  String.raw`read_xlsx('large.xlsx',sheet='数据',range='A1:D50001',header=true,stop_at_empty=false,all_varchar=true,ignore_errors=false)`,
  String.raw`read_json('large.json',format='array',columns={id:'VARCHAR',city:'VARCHAR',qty:'INTEGER',note:'VARCHAR'})`,
]
let sql = setup + 'CREATE TABLE dst(id VARCHAR,city VARCHAR,qty INTEGER,note VARCHAR);\n'
for (let round = 0; round < 4; round++) {
  for (let i = 0; i < readers.length; i++) {
    const reader = readers[(round + i) % readers.length]
    sql += `DELETE FROM dst;
SELECT '${reader.split('(')[0]}',epoch_us(current_timestamp);
INSERT INTO dst SELECT * FROM ${reader};
SELECT epoch_us(current_timestamp);
SELECT count(*),sum(qty),bit_xor(hash(id,city,qty,note)) FROM dst;
`
  }
}
write('bench.sql', sql)
console.log(dir)
