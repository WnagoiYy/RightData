"""Local workflow nodes. JSON stdin/stdout; never writes to source folders/templates."""
import csv
import filecmp
from itertools import chain
from xml.sax.saxutils import escape, quoteattr
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
ET.register_namespace('', NS)


def absolute(value):
    path = Path(value).expanduser()
    if not path.is_absolute():
        raise ValueError('路径必须为绝对路径: ' + str(path))
    return path.resolve()


def sheet_part(archive, name):
    workbook = ET.fromstring(archive.read('xl/workbook.xml'))
    sheets = workbook.findall(f'{{{NS}}}sheets/{{{NS}}}sheet')
    sheet = next((s for s in sheets if s.get('name') == name), None) if name else sheets[0]
    if sheet is None:
        raise ValueError('工作表不存在: ' + name)
    rid = sheet.get(f'{{{REL}}}id')
    rels = ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
    target = next(r.get('Target') for r in rels if r.get('Id') == rid)
    import posixpath
    return target.lstrip('/') if target.startswith('/') else posixpath.normpath('xl/' + target)


def read_xlsx(path, sheet=None, header_row=1):
    with zipfile.ZipFile(path) as archive:
        strings = []
        if 'xl/sharedStrings.xml' in archive.namelist():
            root = ET.fromstring(archive.read('xl/sharedStrings.xml'))
            strings = [''.join(si.itertext()) for si in root]
        root = ET.fromstring(archive.read(sheet_part(archive, sheet)))
        matrix = []
        for row in root.findall(f'{{{NS}}}sheetData/{{{NS}}}row'):
            if int(row.get('r')) < header_row:
                continue
            values = {}
            for cell in row:
                ref = cell.get('r', '')
                letters = re.match('[A-Z]+', ref).group()
                index = 0
                for ch in letters:
                    index = index * 26 + ord(ch) - 64
                raw = cell.find(f'{{{NS}}}v')
                value = raw.text if raw is not None else None
                typ = cell.get('t')
                if typ == 's' and value is not None:
                    value = strings[int(value)]
                elif typ == 'inlineStr':
                    value = ''.join(cell.find(f'{{{NS}}}is').itertext())
                elif typ == 'b' and value is not None:
                    value = value == '1'
                elif value is not None and typ not in ('str', 'e'):
                    value = float(value) if '.' in value or 'e' in value.lower() else int(value)
                values[index - 1] = value
            matrix.append(values)
    if not matrix:
        return []
    headers = matrix[0]
    names = [str(headers.get(i) or f'column_{i + 1}') for i in range(max(headers, default=-1) + 1)]
    if len(set(names)) != len(names):
        raise ValueError('Excel 表头重复')
    return [{name: row.get(i) for i, name in enumerate(names)} for row in matrix[1:] if any(v is not None for v in row.values())]


def text_source(config):
    rows, columns = [], None
    for filename in config['files']:
        path = Path(filename)
        sep = config.get('delimiter') or ('\t' if path.suffix.lower() == '.tsv' else ',')
        if sep == r'\t': sep = '\t'
        if len(sep) != 1 or sep in '\r\n': raise ValueError('分隔符须为单个字符')
        with path.open(encoding=config.get('encoding') or 'utf-8-sig', newline='') as stream:
            reader = csv.reader(stream, delimiter=sep, strict=True,
                                quoting=csv.QUOTE_MINIMAL if config.get('quoted', True) else csv.QUOTE_NONE)
            names = None
            for fields in reader:
                if not fields: continue
                if config.get('trimWhitespace'):
                    fields = ([''.join(cell.split()) for cell in fields] if config.get('removeInnerWhitespace')
                              else [re.sub(r'[\r\n]+', '', cell).strip() for cell in fields])
                if names is None:
                    header = config.get('header', True)
                    names = fields if header else [f'column_{i+1}' for i in range(len(fields))]
                    if not all(names) or len(set(names)) != len(names): raise ValueError(f'{path.name} 表头为空或重复')
                    if columns is not None and names != columns: raise ValueError(f'{path.name} 列与前一文件不一致')
                    columns = names
                    if header: continue
                if len(fields) != len(names): raise ValueError(f'{path.name} 第 {reader.line_num} 行列数不一致')
                rows.append(dict(zip(names, fields)))
    return dict(rows=rows, columns=columns or [], rowCount=len(rows), files=config['files'])


def json_source(config):
    rows = []
    for filename in config['files']:
        value = json.loads(Path(filename).read_text(encoding='utf-8-sig'))
        for key in (config.get('jsonPath') or '').split('.') if config.get('jsonPath') else []:
            if not isinstance(value, dict) or key not in value: raise ValueError('JSON 字段路径不存在: ' + key)
            value = value[key]
        if not isinstance(value, (dict, list)): raise ValueError('JSON 数据源需要对象或数组')
        for item in value if isinstance(value, list) else [value]:
            rows.append(item if isinstance(item, dict) else {'value': item})
    columns = list(dict.fromkeys(key for row in rows for key in row))
    return dict(rows=rows, columns=columns, rowCount=len(rows), files=config['files'])


def connect(config, readonly=False):
    path = absolute(config['databasePath'])
    if not readonly: path.parent.mkdir(parents=True, exist_ok=True)
    if config.get('databaseType', 'sqlite') == 'duckdb':
        import duckdb
        if config.get('agentReadOnly'):
            return duckdb.connect(str(path), read_only=True, config={'enable_external_access': 'false'})
        return duckdb.connect(str(path), read_only=readonly)
    return sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=30) if readonly else sqlite3.connect(path, timeout=30)


def identifier(value):
    if not value or '\x00' in value:
        raise ValueError('表名或字段名无效')
    return '"' + value.replace('"', '""') + '"'


def write_rows(config):
    rows = config.get('rows')
    if not isinstance(rows, list) or not rows or not all(isinstance(row, dict) and row for row in rows):
        raise ValueError('入库节点必须收到非空对象数组')
    keys = list(rows[0])
    if any(set(row) != set(keys) for row in rows):
        raise ValueError('行字段不一致，未写入任何数据')
    table_name = config['table']
    if table_name.startswith('_rightdata_'):
        raise ValueError('目标表名为系统保留名')
    table = identifier(table_name)
    key = config['idempotencyKey']
    digest = hashlib.sha256(json.dumps(rows, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    db = connect(config)
    try:
        db.execute('BEGIN TRANSACTION' if config.get('databaseType') == 'duckdb' else 'BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS _rightdata_workflow_commits (commit_key VARCHAR PRIMARY KEY, digest VARCHAR NOT NULL, row_count BIGINT NOT NULL)')
        previous = db.execute('SELECT digest,row_count FROM _rightdata_workflow_commits WHERE commit_key=?', [key]).fetchone()
        if previous:
            db.rollback()
            return {'rowCount': previous[1], 'alreadyCommitted': True, 'table': table_name}
        if config.get('createTable', True):
            def data_type(field):
                vals = [row[field] for row in rows if row[field] is not None]
                if vals and all(isinstance(v, bool) or isinstance(v, int) for v in vals): return 'BIGINT'
                if vals and all(isinstance(v, (int, float)) for v in vals): return 'DOUBLE'
                return 'VARCHAR'
            db.execute('CREATE TABLE IF NOT EXISTS ' + table + ' (' + ','.join(identifier(k) + ' ' + data_type(k) for k in keys) + ')')
        mode = config.get('mode', 'append')
        if mode == 'replace':
            db.execute('DELETE FROM ' + table)
        elif mode == 'upsert':
            match = config.get('keys', [])
            if isinstance(match, str): match = [s.strip() for s in match.split(',') if s.strip()]
            if not match or not set(match).issubset(keys):
                raise ValueError('更新写入必须配置有效唯一键')
            unique = [tuple(row[k] for k in match) for row in rows]
            if len(set(unique)) != len(unique): raise ValueError('同一批次的更新键重复，未写入任何数据')
            for row in rows:
                if any(row[k] is None for k in match): raise ValueError('更新键不能为空')
                db.execute('DELETE FROM ' + table + ' WHERE ' + ' AND '.join(identifier(k) + '=?' for k in match), [row[k] for k in match])
        elif mode != 'append':
            raise ValueError('未知写入模式')
        def scalar(v):
            return json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v
        db.executemany('INSERT INTO ' + table + ' (' + ','.join(map(identifier, keys)) + ') VALUES (' + ','.join('?' for _ in keys) + ')', ([scalar(row[k]) for k in keys] for row in rows))
        db.execute('INSERT INTO _rightdata_workflow_commits VALUES (?,?,?)', [key, digest, len(rows)])
        db.commit()
        return {'rowCount': len(rows), 'alreadyCommitted': False, 'table': table_name}
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()


def sql(config):
    db = connect(config, readonly=True)
    try:
        if config.get('agentReadOnly') and isinstance(db, sqlite3.Connection):
            def authorize(action, arg1, arg2, database, source):
                if action == sqlite3.SQLITE_FUNCTION:
                    return sqlite3.SQLITE_DENY if (arg2 or '').lower() == 'load_extension' else sqlite3.SQLITE_OK
                if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_RECURSIVE):
                    return sqlite3.SQLITE_OK
                return sqlite3.SQLITE_DENY

            db.set_authorizer(authorize)
        cursor = db.execute(config['sql'], config.get('parameters', []))
        if not cursor.description:
            raise ValueError('SQL 节点必须返回查询结果')
        names = [column[0] for column in cursor.description]
        rows = [dict(zip(names, row)) for row in cursor.fetchall()]
        db.rollback()
        return {'rows': rows, 'columns': names, 'rowCount': len(rows)}
    finally:
        db.close()


def excel(config):
    template = absolute(config['templatePath'])
    output = absolute(config['outputPath'])
    if output == template:
        raise ValueError('输出文件不能覆盖模板')
    bindings = config.get('bindings', [])
    if not bindings:
        raise ValueError('请配置模板单元格绑定')
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(template) as archive:
        changed = {}
        for binding in bindings:
            part = sheet_part(archive, binding.get('sheet'))
            root = changed.setdefault(part, ET.fromstring(archive.read(part)))
            area = root.find(f'{{{NS}}}sheetData')
            ref = binding['cell'].upper()
            if not re.fullmatch(r'[A-Z]{1,3}[1-9][0-9]*', ref): raise ValueError('单元格地址无效')
            rn = re.search(r'\d+', ref).group()
            row = next((r for r in area if r.get('r') == rn), None)
            if row is None:
                row = ET.SubElement(area, f'{{{NS}}}row', {'r': rn})
            cell = next((c for c in row if c.get('r') == ref), None)
            if cell is None: cell = ET.SubElement(row, f'{{{NS}}}c', {'r': ref})
            for child in list(cell): cell.remove(child)
            value = binding.get('value')
            cell.attrib.pop('t', None)
            if isinstance(value, bool):
                cell.set('t', 'b'); ET.SubElement(cell, f'{{{NS}}}v').text = '1' if value else '0'
            elif isinstance(value, (int, float)):
                ET.SubElement(cell, f'{{{NS}}}v').text = str(value)
            elif value is not None:
                cell.set('t', 'inlineStr')
                ET.SubElement(ET.SubElement(cell, f'{{{NS}}}is'), f'{{{NS}}}t').text = str(value)
        for root in changed.values():
            area = root.find(f'{{{NS}}}sheetData')
            area[:] = sorted(area, key=lambda r: int(r.get('r')))
            for row in area:
                row[:] = sorted(row, key=lambda c: (len(re.match('[A-Z]+', c.get('r')).group()), c.get('r')))
        with tempfile.NamedTemporaryFile(dir=output.parent, suffix='.xlsx', delete=False) as temp:
            temporary = Path(temp.name)
        try:
            with zipfile.ZipFile(temporary, 'w', zipfile.ZIP_DEFLATED) as dest:
                for entry in archive.infolist():
                    dest.writestr(entry, ET.tostring(changed[entry.filename], encoding='utf-8', xml_declaration=True) if entry.filename in changed else archive.read(entry.filename))
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)
    return {'path': str(output), 'cellsWritten': len(bindings)}


def excel_columns(result):
    rows, columns = result.get('rows'), result.get('columns')
    if not isinstance(rows, list) or not rows:
        raise ValueError('写入 Excel 需要非空数据行')
    if len(rows) > 1048575:
        raise ValueError('Excel 工作表最多写入 1048575 行数据和一行表头')
    if not columns and isinstance(rows[0], dict):
        columns = list(dict.fromkeys(key for row in rows if isinstance(row, dict) for key in row))
    if not isinstance(columns, list) or not 0 < len(columns) <= 16384:
        raise ValueError('请提供 1 至 16384 列 Excel 表头')
    names = [col.get('name', col.get('title')) if isinstance(col, dict) else col for col in columns]
    if any(not isinstance(name, str) or not name.strip() for name in names) or len(set(names)) != len(names):
        raise ValueError('Excel 表头为空或重复')
    allowed = set(names)
    for i, row in enumerate(rows, 1):
        if isinstance(row, dict):
            if row.keys() - allowed:
                raise ValueError(f'第 {i} 行包含表头之外的字段')
        elif not isinstance(row, list) or len(row) != len(names):
            raise ValueError(f'第 {i} 行列数与表头不一致')
    return names


def excel_letter(index):
    letters = ''
    while index:
        index, digit = divmod(index - 1, 26)
        letters = chr(65 + digit) + letters
    return letters


INVALID_XML = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]')


def excel_cell(ref, value):
    if value is None:
        return f'<c r="{ref}"/>'
    if isinstance(value, bool):
        return f'<c r="{ref}" t="b"><v>{int(value)}</v></c>'
    # Excel rounds numeric cells beyond 15 significant digits. Keep identifiers exact.
    if isinstance(value, (int, float)) and abs(value) < 10**15:
        return f'<c r="{ref}"><v>{value}</v></c>'
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    text = str(value)
    if len(text) > 32767 or INVALID_XML.search(text):
        raise ValueError(f'单元格 {ref} 内容过长或包含非法字符')
    # Literal inline strings preserve leading zeroes, spaces and apparent formulas.
    text = escape(text).replace('\r', '&#13;')
    return f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>'


def write_sheet(stream, names, rows):
    letters = [excel_letter(index + 1) for index in range(len(names))]
    if stream:
        stream.write(f'<worksheet xmlns="{NS}"><sheetData>'.encode())
    for number, row in enumerate(chain([names], rows), 1):
        values = (row.get(name) for name in names) if isinstance(row, dict) else row
        cells = ''.join(excel_cell(col + str(number), val) for col, val in zip(letters, values))
        if stream:
            stream.write(f'<row r="{number}">{cells}</row>'.encode())
    if stream:
        stream.write(b'</sheetData></worksheet>')


def write_result_xlsx(path, result):
    names = excel_columns(result)
    sheet = result.get('sheet') or 'Sheet1'
    if len(sheet) > 31 or re.search(r"[:\\/?*\[\]\x00-\x1f]", sheet) or sheet.startswith("'") or sheet.endswith("'") or not sheet.strip():
        raise ValueError('工作表名无效，请使用不超过 31 个字符的名称')
    if path.suffix.lower() != '.xlsx':
        raise ValueError('Excel 输出文件须使用 .xlsx 扩展名')
    if path.exists() and not path.is_file():
        raise ValueError('输出路径不是文件')
    rows = result['rows']
    info = {'path': str(path), 'rowCount': len(rows), 'sheet': sheet}
    if result.get('preview'):
        write_sheet(None, names, rows)
        if path.exists() and not result.get('overwrite'):
            raise ValueError('目标文件已存在，请更换文件名或允许覆盖')
        return info
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix='.xlsx', delete=False) as temp:
        temporary = Path(temp.name)
    try:
        with zipfile.ZipFile(temporary, 'w', zipfile.ZIP_DEFLATED) as archive:
            def entry(name):
                item = zipfile.ZipInfo(name)
                item.compress_type = zipfile.ZIP_DEFLATED
                return item
            archive.writestr(entry('[Content_Types].xml'), '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
            archive.writestr(entry('_rels/.rels'), '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
            archive.writestr(entry('xl/workbook.xml'), f'<workbook xmlns="{NS}" xmlns:r="{REL}"><sheets><sheet name={quoteattr(sheet)} sheetId="1" r:id="rId1"/></sheets></workbook>')
            archive.writestr(entry('xl/_rels/workbook.xml.rels'), f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
            with archive.open(entry('xl/worksheets/sheet1.xml'), 'w') as stream:
                write_sheet(stream, names, rows)
        # A retry after another sink failed must not replace an unrelated workbook.
        if result.get('overwrite'):
            os.replace(temporary, path)
        else:
            try:
                if os.name == 'nt':
                    os.rename(temporary, path)
                else:
                    os.link(temporary, path)
            except FileExistsError:
                if not filecmp.cmp(temporary, path, shallow=False):
                    raise ValueError('目标文件已存在，请更换文件名或允许覆盖')
                info['alreadyCommitted'] = True
    finally:
        temporary.unlink(missing_ok=True)
    return info


def excel_write(config):
    return write_result_xlsx(absolute(config.get('outputPath', '')), config)


HANDLERS = {'text-source': text_source, 'json-source': json_source, 'write': write_rows, 'sql': sql, 'excel': excel, 'excel-write': excel_write}

if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        value = HANDLERS[request['kind']](request['config'])
        print(json.dumps({'ok': True, 'value': value}, ensure_ascii=False, default=str))
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False))
        sys.exit(1)
