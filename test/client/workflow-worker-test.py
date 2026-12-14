import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
import zipfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker', ROOT / 'client/src-tauri/src/workflow_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class WorkflowWorkerTest(unittest.TestCase):
    def setUp(self):
        root = ROOT / 'test/runtime/workflow-worker'
        root.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=root)
        self.path = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_mobile_daily_and_monthly_rows_are_identified_by_name(self):
        template = ROOT / 'deploy/examples/dacp-daily/product-daily.flow.json'
        nodes = json.loads(template.read_text(encoding='utf8'))['job']['flow']['nodes']
        query = next(n['data']['config']['sql'] for n in nodes if n['id'] == 'read-mobile')
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE mobile ("指标" TEXT, "全省" INTEGER)')
            day, month = ('日新增', 1), ('月累计新增', 13)
            for rows, expected in [([month, day], [day, month]), ([day, month], [day, month]),
                                   ([day, day], []), ([month], [])]:
                with self.subTest(rows=rows):
                    db.execute('DELETE FROM mobile')
                    db.executemany('INSERT INTO mobile VALUES (?, ?)', rows)
                    self.assertEqual(db.execute(query).fetchall(), expected)

    def config(self, **extra):
        return dict(databasePath=str(self.path / 'test.sqlite'), table='业务结果', idempotencyKey='flow:20261208:write', rows=[{'id': 1, '城市': '贵阳'}], **extra)

    def test_commit_survives_new_connection_and_retry(self):
        config = self.config()
        self.assertFalse(worker.write_rows(config)['alreadyCommitted'])
        config['rows'] = [{'id': 2, '城市': '遵义'}]
        self.assertTrue(worker.write_rows(config)['alreadyCommitted'])
        self.assertEqual(worker.sql(dict(config, sql='SELECT * FROM 业务结果'))['rows'], [{'id': 1, '城市': '贵阳'}])

    def test_failed_write_rolls_back_data_and_ledger(self):
        config = self.config()
        worker.write_rows(config)
        bad = dict(config, idempotencyKey='next', mode='replace', rows=[{'missing': 7}], createTable=False)
        with self.assertRaises(sqlite3.OperationalError): worker.write_rows(bad)
        self.assertEqual(worker.sql(dict(config, sql='SELECT COUNT(*) AS n FROM 业务结果'))['rows'][0]['n'], 1)
        self.assertEqual(worker.sql(dict(config, sql='SELECT COUNT(*) AS n FROM _rightdata_workflow_commits'))['rows'][0]['n'], 1)

    def test_sql_node_is_readonly(self):
        config = self.config()
        worker.write_rows(config)
        with self.assertRaises(sqlite3.OperationalError): worker.sql(dict(config, sql='DELETE FROM 业务结果 RETURNING *'))

    def test_upsert_duplicate_keys_rejected(self):
        config = self.config(mode='upsert', keys=['id'])
        config['rows'] *= 2
        with self.assertRaisesRegex(ValueError, '更新键重复'): worker.write_rows(config)

    def test_text_source_handles_csv_tsv_and_custom_txt(self):
        path = self.path / 'a.csv'
        path.write_bytes('城市,备注\r\n 贵阳 ,"甲,乙\r\n丙"\r\n'.encode('utf-8-sig'))
        config = dict(files=[str(path)])
        self.assertEqual(worker.text_source(config)['rows'], [{'城市': ' 贵阳 ', '备注': '甲,乙\r\n丙'}])
        self.assertEqual(worker.text_source(dict(config, trimWhitespace=True))['rows'], [{'城市': '贵阳', '备注': '甲,乙丙'}])
        path.write_text('备注\n" 甲 乙\t丙\n丁 "', encoding='utf8')
        self.assertEqual(worker.text_source(dict(config,trimWhitespace=True,removeInnerWhitespace=True))['rows'], [{'备注':'甲乙丙丁'}])
        path = self.path / 'a.tsv' 
        path.write_text('备注\t数量\n"甲"\t002', encoding='gb18030')
        self.assertEqual(worker.text_source(dict(files=[str(path)],encoding='gb18030',quoted=False))['rows'], [{'备注':'"甲"','数量':'002'}])
        path = self.path / 'a.txt'
        path.write_text('甲|乙\n丙|丁', encoding='utf8')
        self.assertEqual(worker.text_source(dict(files=[str(path)],delimiter='|',header=False))['rows'][1], {'column_1':'丙','column_2':'丁'})
        with self.assertRaisesRegex(ValueError,'单个字符'): worker.text_source(dict(files=[str(path)],delimiter='||'))

    def test_json_object_array_and_nested_rows(self):
        path=self.path/'a.json'
        config=dict(files=[str(path)])
        for value,expected in [({'城市':'贵阳'},[{'城市':'贵阳'}]),([{'a':1},{'b':[2]}],[{'a':1},{'b':[2]}]),([0,False],[{'value':0},{'value':False}]),([],[])]:
            path.write_text(json.dumps(value), encoding='utf-8-sig')
            self.assertEqual(worker.json_source(config)['rows'],expected)
        path.write_text('{"data":{"items":[{"a":1}]}}', encoding='utf8')
        self.assertEqual(worker.json_source(dict(config,jsonPath='data.items'))['columns'],['a'])
        with self.assertRaisesRegex(ValueError,'不存在'): worker.json_source(dict(config,jsonPath='data.rows'))

    def test_new_workbook_preserves_identifiers_and_literals_and_replays(self):
        path = self.path / 'out' / '结果20261208.xlsx'
        row = {'编码': '0005', '金额': 2.25, '地区': ' 贵阳\r\n遵义 ', '标识': 123456789012345678,
               '文本': '=1+1', '备注': None, '是否有效': False, '其他': {'品牌': ['甲', '乙']}}
        config = {'rows': [row], 'sheet': '账期 12&08'}
        self.assertEqual(worker.write_result_xlsx(path, {**config, 'preview': True})['rowCount'], 1)
        self.assertFalse(path.parent.exists())
        worker.write_result_xlsx(path, config)
        initial = path.read_bytes()
        self.assertTrue(worker.write_result_xlsx(path, config)['alreadyCommitted'])
        self.assertEqual(path.read_bytes(), initial)
        self.assertEqual(worker.read_xlsx(path, config['sheet']),
                         [{**row, '标识': str(row['标识']), '其他': '{"品牌":["甲","乙"]}'}])
        with zipfile.ZipFile(path) as archive:
            sheet = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
            self.assertEqual(sheet.findall(f'.//{{{worker.NS}}}f'), [])
        with self.assertRaisesRegex(ValueError, '已存在'):
            worker.write_result_xlsx(path, {'rows': [{'编码': '1'}]})
        with self.assertRaisesRegex(ValueError, '单元格'):
            worker.write_result_xlsx(path, {'rows': [{'编码': 'x' * 32768}], 'overwrite': True})
        self.assertEqual(initial, path.read_bytes())
        self.assertEqual(list(path.parent.iterdir()), [path])

    def test_excel_preview_catches_invalid_content_without_creating_a_file(self):
        path = self.path / 'test.xlsx'
        for update in [{'sheet': '错误/名称'}, {'sheet': '甲' * 32}, {'rows': [{'id': 'a\x1eb'}]},
                       {'rows': [{'id': '甲' * 32768}]}, {'columns': ['id'], 'rows': [{'id': 1}, {'other': 2}]}]:
            with self.subTest(field=next(iter(update))):
                with self.assertRaises(ValueError):
                    worker.write_result_xlsx(path, {'preview': True, 'rows': [{'id': 1}], **update})
                self.assertFalse(path.exists())

    def test_ordered_xlsx_and_template_preserved(self):
        template = self.path / 'template.xlsx'
        worker.write_result_xlsx(template, {'columns': ['B列', 'A列'], 'rows': [{'A列': '你好', 'B列': 5}]})
        before = template.read_bytes()
        self.assertEqual(worker.read_xlsx(template), [{'B列': 5, 'A列': '你好'}])
        output = self.path / 'output.xlsx'
        worker.excel(dict(templatePath=str(template), outputPath=str(output), bindings=[dict(cell='B4', value='保留'), dict(cell='B3', value=7), dict(cell='A3', value=6)]))
        self.assertEqual(template.read_bytes(), before)
        with zipfile.ZipFile(output) as archive:
            sheet = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
            rows = sheet.findall(f'{{{worker.NS}}}sheetData/{{{worker.NS}}}row')
            self.assertEqual([row.get('r') for row in rows], ['1', '2', '3', '4'])
            self.assertEqual([cell.get('r') for cell in rows[2]], ['A3', 'B3'])
        with self.assertRaisesRegex(ValueError, '不能覆盖'): worker.excel(dict(templatePath=str(template), outputPath=str(template), bindings=[dict(cell='A1', value=0)]))

if __name__ == '__main__': unittest.main()
