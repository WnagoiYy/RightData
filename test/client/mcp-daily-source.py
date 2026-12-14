"""从原始三段 SQL 独立生成渠道日报的行数和摘要，供 MCP 实网测试核对。"""
import argparse
from collections import Counter
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import uuid
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def query(sql):
    host = "http://135.10.141.31:9000"
    body = dict(dsName="VERTICA_MKT_9Z999_1", dsSchema="gz999", teamName="GROUP_MKT_999",
                runEnv="METADBS", env="prod", queueName="", runSql=sql, limit=1000,
                reqKey=uuid.uuid4().hex[:16], dimcode="", isExplain=False, hasRemote="false")
    request = urllib.request.Request(host + "/dacp/dataquery/runsqls", json.dumps(body).encode(),
        headers={"Accept": "application/json", "X-Requested-With": "XMLHttpRequest",
                 "Content-Type": "application/json;charset=UTF-8", "Referer": host + "/dacp/dataquery/data_query",
                 "Cookie": "JSESSIONID=" + os.environ["DACP_JSESSIONID"]})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=120) as response:
        result = json.load(response)["results"][0]
    if not result.get("success"):
        raise RuntimeError("DACP 未能执行基准查询，请核对当前会话、团队和账期")
    return result["datas"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="包含全渠道、泛渠道、指定工号三段原始 SQL 的文本")
    parser.add_argument("period", type=date.fromisoformat, help="YYYY-MM-DD")
    args = parser.parse_args()
    period = args.period
    parts = re.split(r"(?m)^\s*--\s*(全渠道|泛渠道|指定工号)\s*$", args.source.read_text(encoding="utf-8-sig"))
    assert parts[1::2] == ["全渠道", "泛渠道", "指定工号"]
    canonical = []
    scopes = Counter()
    for channel, sql in zip(parts[1::2], parts[2::2]):
        for name, value in {"taskid": period.strftime("%Y%m%d"), "taskdate": period.isoformat(),
                            "d_taskid": period.replace(day=1).isoformat()}.items():
            sql = sql.replace("${" + name + "}", value)
        sql = sql.strip().rstrip(";")
        rows = query(sql)
        expected = query("SELECT COUNT(*) AS n FROM (\n" + sql + "\n) t")[0]["n"]
        if len(rows) != int(expected):
            raise RuntimeError(f"{channel} 预览只有 {len(rows)} 行，原始结果为 {expected} 行，不能用作基准")
        scopes[channel] = len(rows)
        for row in rows:
            row.update(账期=period.strftime("%Y%m%d"), 渠道口径=channel)
            normalized = {key: None if value is None else str(value) for key, value in row.items()}
            canonical.append(json.dumps(normalized, ensure_ascii=False, sort_keys=True, separators=(",", ":")))
    digest = hashlib.sha256("\n".join(sorted(canonical)).encode()).hexdigest()
    target = Path(__file__).resolve().parents[1] / "results/dacp-daily/source-check.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(dict(date=period.isoformat(), sourceRows=len(canonical), rowDigest=digest,
                                     scopes=scopes), ensure_ascii=False, indent=2), encoding="utf-8")
    print(period, dict(scopes), digest)


if __name__ == "__main__":
    main()
