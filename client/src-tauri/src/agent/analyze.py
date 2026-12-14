import csv
import io
import json
import platform
import re
from collections import Counter
from decimal import Decimal, InvalidOperation, localcontext
from itertools import islice


ROW_LIMIT = 20_000


def load_rows(source):
    kind = source["kind"]
    if kind == "rows":
        return source["rows"], None
    if kind == "json":
        rows = json.loads(source["text"], parse_float=str)
        return rows, None
    reader = csv.DictReader(io.StringIO(source["text"]), delimiter="\t" if kind == "tsv" else ",")
    fields = reader.fieldnames
    if not fields or any(not field.strip() for field in fields) or len(fields) != len(set(fields)):
        raise ValueError("表头为空或有重复列名")
    return list(islice(reader, ROW_LIMIT + 1)), fields


def number(value):
    try:
        text = str(value).strip()
        result = Decimal(text) if len(text) <= 64 else None
    except InvalidOperation:
        return None
    if result is not None and result.is_finite() and -60 <= result.adjusted() <= 60:
        return result
    return None


def statistics(values):
    if not values:
        return {"numericCount": 0}
    with localcontext() as ctx:
        ctx.prec = 160
        total = sum(values, Decimal(0))
        return {"numericCount": len(values), "sum": str(total), "mean": str(total / len(values)),
                "min": str(min(values)), "max": str(max(values))}


def summarize_groups(rows, group_by, metric, report=False):
    groups = {}
    for row in rows:
        raw = row.get(group_by) if group_by else "合计"
        label = str(raw)
        key = (label, type(raw).__name__) if report else (label, "")
        group = groups.setdefault(key, {"count": 0, "values": [], "raw": raw})
        group["count"] += 1
        if metric is not None and (value := number(row.get(metric))) is not None:
            group["values"].append(value)
    items = []
    for (label, _), group in sorted(groups.items(), key=lambda entry: (-entry[1]["count"], entry[0]))[:30]:
        item = {"group": label[:150], "rowCount": group["count"]}
        if report and group_by and len(label) <= 150 and isinstance(group["raw"], (str, bool, int, type(None))):
            item["filterValue"] = group["raw"]
        if metric is not None:
            item.update(statistics(group["values"]))
        items.append(item)
    return {"groupCount": len(groups), "groupsTruncated": len(groups) > 30, "groups": items}


def identifier(field):
    return field.get("primaryKey") or any(
        re.search(r"(?:^|[^a-z0-9])id$|编号$|标识$|编码$", field[key], flags=re.I)
        for key in ("name", "label")
    )


def analyze_report(source, rows, group_by, metric):
    fields = source["fields"]
    numeric = {field["name"] for field in fields if not identifier(field) and re.search(
        r"INT|DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL", field["dataType"], flags=re.I
    )}
    result = {key: source[key] for key in ("report", "hasFilters", "totalRows", "analyzedRows", "complete")}
    result["fields"] = fields
    if group_by or metric:
        def resolve(value):
            if not value or any(field["name"] == value for field in fields):
                return value
            matches = [field["name"] for field in fields if field["label"] == value]
            return matches[0] if len(matches) == 1 else value

        group_by, metric = resolve(group_by), resolve(metric)
        if group_by and not any(field["name"] == group_by and not identifier(field) for field in fields):
            return {**result, "error": "分组字段不在可分组的报表显示列中"}
        if metric and metric not in numeric:
            return {**result, "error": "指标须为报表显示列中的非标识数值字段"}
        return {**result, "groupBy": group_by, "metric": metric,
                **summarize_groups(rows, group_by, metric, report=True)}

    result.update(metrics={}, dimensions={}, monthlyCounts={}, dateRanges={}, distinctIdentifiers={})
    for field in fields:
        key = field["name"]
        values = [row[key] for row in rows if row.get(key) not in (None, "")]
        if not values:
            continue
        field_type = field["dataType"].upper()
        if identifier(field) and len(result["distinctIdentifiers"]) < 8:
            result["distinctIdentifiers"][key] = len(set(map(str, values)))
        elif key in numeric and len(result["metrics"]) < 15:
            result["metrics"][key] = statistics([value for raw in values if (value := number(raw)) is not None])
        elif (field_type.startswith(("DATE", "TIMESTAMP")) or re.search(r"(?:^|_)date$|日期$", key, re.I)) and len(result["monthlyCounts"]) < 5:
            dates = [str(value)[:10] for value in values if re.match(r"^\d{4}-\d{2}-\d{2}", str(value))]
            if dates:
                counts = Counter(date[:7] for date in dates)
                result["dateRanges"][key] = {"min": min(dates), "max": max(dates)}
                result["monthlyCounts"][key] = dict(sorted(counts.items())[-24:])
        elif field_type in ("VARCHAR", "BOOLEAN") and len(result["dimensions"]) < 12:
            counts = Counter(values)
            if len(counts) <= min(50, max(3, len(values) // 2)):
                result["dimensions"][key] = {"distinctCount": len(counts), "top": [
                    {"value": str(value)[:150], "rowCount": count,
                     **({"filterValue": value} if len(str(value)) <= 150 else {})}
                    for value, count in counts.most_common(8)
                ]}
    return result


def main(source, group_by=None, metric=None, analyses=None):
    version = platform.python_version()
    if source["kind"] == "version":
        return {"pythonVersion": version}
    try:
        rows, fields = load_rows(source)
        if not isinstance(rows, list) or len(rows) > ROW_LIMIT or any(not isinstance(row, dict) or None in row for row in rows):
            raise ValueError("请提供最多 20,000 行的表格或对象数组")
        if "report" in source:
            if analyses is not None:
                results = []
                for step in analyses:
                    result = analyze_report(source, rows, step.get("groupBy"), step.get("metric"))
                    if "error" in result:
                        return {"error": result["error"]}
                    results.append(result)
                return {"analyses": results}
            return analyze_report(source, rows, group_by, metric)
        columns = fields or list(dict.fromkeys(key for row in rows for key in row))
        if len(columns) > 300:
            raise ValueError("分析最多支持 300 列")
        if any(field and field not in columns for field in (group_by, metric)):
            return {"error": "分析字段不存在", "columns": columns}
        return {
            "file": source.get("name"), "sheet": source.get("sheet"), "pythonVersion": version,
            "rowCount": len(rows), "columns": columns, **summarize_groups(rows, group_by, metric),
        }
    except (ValueError, csv.Error, TypeError):
        return {"error": "数据格式无效或超出分析限制"}
