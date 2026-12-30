import sys, json, types
wire = sys.stdout
sys.stdout = sys.stderr
def send(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False), file=wire, flush=True)
def rpc(*args):
    send({"call": args})
    response = json.loads(input())
    if "error" in response:
        raise RuntimeError(response["error"])
    return response["data"]
try:
    request = json.loads(input())
    class Context(dict):
        preview_read = False
        def __getitem__(self, key):
            if key == "preview":
                self.preview_read = True
            return super().__getitem__(key)
        def get(self, key, default=None):
            return self[key] if key in self else default
    ctx = Context(request["ctx"])
    http = types.SimpleNamespace(
        get=lambda url, options=None: rpc("get", url, None, options),
        post=lambda url, body, options=None: rpc("post", url, body, options),
        xlsx=lambda url, options=None: rpc("xlsx", url, None, options),
        download=lambda url, options=None: rpc("download", url, None, options))
    csv = types.SimpleNamespace(parse=lambda text, sep=",": rpc("csv", text, sep))
    scope = dict(http=http, csv=csv, sleep=lambda ms: rpc("sleep", ms), ctx=ctx)
    exec(compile(request["code"], "script.py", "exec"), scope)
    data = scope["main"](ctx)
    if isinstance(data, list):
        data = {"rows": data}
    rows = data["rows"]
    if data.get("truncated") or (data.get("rowCount") is not None and int(data["rowCount"]) != len(rows)):
        raise ValueError("脚本返回的数据不完整，请取全后再导入")
    send({"previewRead": ctx.preview_read or "preview" in request["code"], "rows": rows, "columns": data.get("columns", list(rows[0]) if rows else [])})
except Exception as exc:
    send({"error": "Python " + type(exc).__name__ + ": " + str(exc)[:512]})
