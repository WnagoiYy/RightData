"""Exercise an extracted server package in a network-disabled Linux container."""
import json
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.parse import quote
from urllib.request import Request, urlopen
from uuid import uuid4


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def encrypted_query(cli, path, password, sql):
    # Send the key to the independent read-only verifier over stdin.
    statements = ("SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; "
        f"ATTACH {literal(path)} AS verify (READ_ONLY, ENCRYPTION_KEY {literal(password)}); "
        f"USE verify; {sql};\n")
    proc = subprocess.run([cli, "-batch", "-bail", "-json", "-init", "/dev/null", ":memory:"],
        input=statements, capture_output=True, text=True)
    if proc.returncode:
        raise RuntimeError(f"Independent DuckDB check failed for {path.name}")
    return json.loads(proc.stdout or "[]")


def digests(cli, path, password):
    def query(sql):
        return encrypted_query(cli, path, password, sql)

    assert query("SELECT encrypted FROM duckdb_databases() WHERE database_name='verify'") == [{"encrypted": True}]
    tables = query("SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name='verify' AND NOT internal")
    def identifier(name):
        return '"' + name.replace('"', '""') + '"'
    parts = []
    for table in tables:
        schema, name = table["schema_name"], table["table_name"]
        parts.append(f"SELECT {literal(schema)} AS s,{literal(name)} AS n,count(*) AS c,"
            f"coalesce(bit_xor(hash(t)),0) AS h FROM {identifier(schema)}.{identifier(name)} t")
    return {(r["s"], r["n"]): (r["c"], r["h"]) for r in query(" UNION ALL ".join(parts))}


def check_business_backup(package, root, fixture, cli, api, port, token, restart, stop, pid):
    assert {name for _, name in socket.if_nameindex()} == {"lo"}, "expected loopback only"
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1, "unexpected IPv4 route"
    ext = package / "resource/duckdb/v2.0.1/linux_amd64/httpfs.duckdb_extension"
    assert str(ext) in Path(f"/proc/{pid()}/maps").read_text(), "server did not load packaged httpfs"
    assert "v2.0.1" in subprocess.check_output([cli, "--version"], text=True)
    print("Linux offline: loopback only, no IPv4 route, packaged v2.0.1 httpfs mapped by server.", flush=True)
    source, = fixture.glob("*.business.duckdb")
    password = sys.stdin.readline().rstrip("\r\n")
    assert password, "business database password required on stdin"
    original = digests(cli, source, password)
    assert original and sum(v[0] for v in original.values()) > 0
    print(f"Input: {len(original)} encrypted tables, {sum(v[0] for v in original.values())} rows.", flush=True)

    def upload(path, name, key):
        boundary = uuid4().hex
        body = bytearray()
        for field, value in (("name", name), ("password", key)):
            body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"\r\n\r\n{value}\r\n'.encode())
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode())
        body.extend(path.read_bytes())
        body.extend(f"\r\n--{boundary}--\r\n".encode())
        req = Request(f"http://127.0.0.1:{port}/api/v1/data-files/upload", data=bytes(body),
            headers={"Authorization": "Bearer " + token(), "Content-Type": "multipart/form-data; boundary=" + boundary})
        with urlopen(req, timeout=60) as response:
            result = json.load(response)
        assert result["code"] == "ok"
        return result["data"]["id"]

    dataset = upload(source, "business.duckdb", password)
    base = f"/api/v1/datasets/{dataset}"
    visible = api(base + "/tables")["tables"]
    table = next(n for n in visible if original.get(("main", n), (0,))[0] > 0)
    result = api(base + "/tables/" + quote(table, safe="") + "/query", "POST", {"limit": 1})
    assert len(result["rows"]) == 1 and int(result["total"]) == original["main", table][0]
    probe = "offline_" + uuid4().hex[:12]
    api(base + "/schema:mutate", "POST", {"action": "create_table", "table": probe,
        "fields": [{"name": "id", "dataType": "BIGINT", "primaryKey": True, "nullable": False},
                   {"name": "label", "dataType": "VARCHAR"}]}, str(uuid4()))
    row = {"id": "9007199254740993", "label": "断网备份"}
    api(f"{base}/tables/{probe}/records:mutate", "POST", {"operations": [{"action": "insert", "values": row}]}, str(uuid4()))
    restart()
    def check_row(db):
        result = api(f"/api/v1/datasets/{db}/tables/{probe}/query", "POST", {"fields": ["id", "label"], "limit": 2})
        assert result["rows"] == [row] and result["total"] == 1
    check_row(dataset)
    print("Write: API insert, server restart, BIGINT and Chinese text read back exactly.", flush=True)
    job = api(f"/api/v1/data-files/{dataset}/backups", "POST", {}, str(uuid4()))
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        status = api("/api/v1/jobs/" + job["jobId"])
        if status["state"] == "succeeded":
            break
        assert status["state"] not in {"failed", "canceled", "expired"}, status["state"]
        time.sleep(0.1)
    else:
        raise TimeoutError("Backup job timed out")
    backup = status["result"]["dataFileId"]
    backup_key = api(f"/api/v1/data-files/{backup}/password")["password"]
    downloaded = root / "download.duckdb"
    req = Request(f"http://127.0.0.1:{port}/api/v1/data-files/{backup}/download",
        headers={"Authorization": "Bearer " + token()})
    with urlopen(req, timeout=60) as response:
        downloaded.write_bytes(response.read())
    restored = upload(downloaded, "restored.duckdb", backup_key)
    assert restored != dataset
    restart()
    check_row(restored)
    stop()
    databases = root / "data/databases"
    committed = digests(cli, databases / (dataset + ".duckdb"), password)
    assert digests(cli, downloaded, backup_key) == committed
    assert digests(cli, databases / (restored + ".duckdb"), backup_key) == committed
    for table, digest in original.items():
        if table[1] != "_rd_operations":
            assert committed[table] == digest, "pre-existing table content changed"
    print(f"Backup/restore: downloaded encrypted backup, independent restored dataset, "
        f"second restart, counts and row hashes matched across all {len(committed)} tables.", flush=True)
