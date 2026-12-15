//! DACP returns only preview rows for normal queries. Retrieve a single
//! validated LISTAGG envelope instead. Keep all packing details out of nodes.
use crate::{
    collector::{check_dacp_session, fetch_dacp_page},
    error::{Result, TransportError},
    workflow_sql::{self, Query, identifier},
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub(crate) const DEFAULT_ROWS: usize = 100_000;
const MAX_ROWS: usize = 1_000_000;
const MAX_BYTES: usize = 32_000_000;
const FORMAT: &str = "ordinal-mask-v1";
const RS: char = '\x1e';
const US: char = '\x1f';
const MARKETS: [&str; 3] = [
    "VERTICA_MKT_9Z999_1",
    "VERTICA_MKT_GZ999_2",
    "VERTICA_MKT_999",
];

fn invalid(message: impl Into<String>) -> TransportError {
    TransportError::validation("dacp_incomplete_result", message)
}

fn row_limit(value: &Value) -> Result<usize> {
    if value.is_null() || value.as_str() == Some("") {
        return Ok(DEFAULT_ROWS);
    }
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| (1..=MAX_ROWS).contains(n))
        .ok_or_else(|| invalid("集市查询行数须在 1 到 1000000 之间"))
}

fn columns(metadata: &Value) -> Result<Vec<&str>> {
    let fields = metadata["columns"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("DACP 未返回结果列"))?;
    let mut seen = HashSet::with_capacity(fields.len());
    fields
        .iter()
        .map(|col| {
            let name = col
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| invalid("DACP 未返回有效列名"))?;
            if !seen.insert(name.to_lowercase()) {
                return Err(invalid("结果列重名，请在 SQL 中为各列指定不同别名"));
            }
            Ok(name)
        })
        .collect()
}

fn packed_query(query: &Query<'_>, columns: &[&str], limit: usize) -> Result<String> {
    let mut ordinal = "__rd_ordinal".to_string();
    while columns.iter().any(|c| {
        c.eq_ignore_ascii_case(&ordinal) || c.eq_ignore_ascii_case(&format!("{ordinal}_sort"))
    }) {
        ordinal.push('_');
    }
    let ranked = query.ranked(columns, &ordinal, limit + 1)?;
    let ord = format!("CAST(r.{} AS VARCHAR(20))", identifier(&ordinal));
    // Octal literals produce exactly one byte in Vertica. INSTRB avoids
    // text collations that ignore control characters.
    let rs = format!("E'\\{:03o}'", RS as u8);
    let us = format!("E'\\{:03o}'", US as u8);
    let sep = format!(" || {us} || ");
    let mut values = Vec::new();
    let mut mask = Vec::new();
    let mut sizes = Vec::new();
    let mut conflicts = Vec::new();
    let mut too_long = Vec::new();
    let mut types = Vec::new();
    for (i, column) in columns.iter().enumerate() {
        let field = format!("r.{}", identifier(column));
        let text = format!("IFNULL(CAST({field} AS VARCHAR(65000)), '')");
        let bytes = format!("OCTET_LENGTH(IFNULL(CAST({field} AS LONG VARCHAR({MAX_BYTES})), ''))");
        mask.push(format!("CASE WHEN {field} IS NULL THEN '1' ELSE '0' END"));
        conflicts.push(format!(
            "INSTRB({text}, {rs}) > 0 OR INSTRB({text}, {us}) > 0"
        ));
        too_long.push(format!("{bytes} > 65000"));
        sizes.push(bytes);
        values.push(text);
        // DACP has no type metadata. An aggregate sample in its native type
        // handles leading NULLs without guessing whether '0001' is a number.
        types.push(format!("MAX({field}) AS __rd_type_{i}"));
    }
    let record = format!(
        "{ord}{sep}({}){sep}{}{sep}'0'",
        mask.join(" || "),
        values.join(&sep)
    );
    // Ordered LISTAGG on this cluster may silently drop records. Rank inside
    // the query, aggregate without WITHIN GROUP, and restore order on decode.
    Ok(format!("SELECT LISTAGG({record} USING PARAMETERS max_length={MAX_BYTES}, separator={rs}, on_overflow='ERROR') AS __dacp_payload,
        '{FORMAT}' AS __dacp_format, COUNT(*) AS __dacp_rows,
        COALESCE(SUM({} + {} + OCTET_LENGTH({ord})), 0) + CASE WHEN COUNT(*) > 0 THEN COUNT(*) - 1 ELSE 0 END AS __dacp_bytes,
        COALESCE(SUM(CASE WHEN {} THEN 1 ELSE 0 END), 0) AS __dacp_collisions,
        COALESCE(SUM(CASE WHEN {} THEN 1 ELSE 0 END), 0) AS __dacp_oversize,
        {} FROM (\n{ranked}\n) AS r",
        sizes.join(" + "), 2 * columns.len() + 3, conflicts.join(" OR "), too_long.join(" OR "), types.join(", ")))
}

fn count(value: &Value) -> Result<usize> {
    let number = value.as_u64().and_then(|n| n.try_into().ok()).or_else(|| {
        let text = value.as_str()?;
        let (integer, fraction) = text.split_once('.').unwrap_or((text, "0"));
        if fraction.is_empty() || !fraction.bytes().all(|b| b == b'0') {
            return None;
        }
        integer.parse().ok()
    });
    number.ok_or_else(|| invalid("DACP 返回了无效的校验计数"))
}

fn cell(text: &str, flag: u8, sample: &Value) -> Result<Value> {
    if flag == b'1' && text.is_empty() {
        return Ok(Value::Null);
    }
    if flag != b'0' {
        return Err(invalid("DACP 的 NULL 标记和值不一致"));
    }
    match sample {
        Value::Number(_) => text
            .trim()
            .parse::<serde_json::Number>()
            .map(Value::Number)
            .map_err(|_| invalid("DACP 数值无法无损解析，请在查询中转为文本")),
        Value::Bool(_) => match text {
            "t" | "true" | "1" => Ok(Value::Bool(true)),
            "f" | "false" | "0" => Ok(Value::Bool(false)),
            _ => Err(invalid("DACP 布尔值无效")),
        },
        Value::String(_) => Ok(Value::String(text.to_owned())),
        _ => Err(invalid("DACP 返回的字段类型无效")),
    }
}

fn unpack(page: &Value, columns: &[&str], limit: usize) -> Result<Vec<Value>> {
    let row = page["rows"]
        .as_array()
        .filter(|items| items.len() == 1)
        .and_then(|items| items[0].as_object())
        .ok_or_else(|| invalid("DACP 未返回完整聚合结果"))?;
    let field = |key: &str| {
        row.get(key)
            .or_else(|| row.get(&key.to_ascii_uppercase()))
            .ok_or_else(|| invalid("DACP 返回结果缺少校验字段"))
    };
    if field("__dacp_format")? != FORMAT {
        return Err(invalid("DACP 返回结果格式不匹配"));
    }
    let n = count(field("__dacp_rows")?)?;
    let size = count(field("__dacp_bytes")?)?;
    if n > limit {
        return Err(invalid(format!(
            "结果超过 {limit} 行，请缩小查询范围或调整流程行数上限，未返回部分数据"
        )));
    }
    if size > MAX_BYTES || count(field("__dacp_oversize")?)? > 0 {
        return Err(invalid(
            "集市结果超过 32000000 字节或单个字段超过 65000 字节，请缩小查询范围",
        ));
    }
    if count(field("__dacp_collisions")?)? > 0 {
        return Err(invalid(
            "结果包含 RS 或 US 控制字符，请在查询中处理后重试，未返回部分数据",
        ));
    }
    let data = field("__dacp_payload")?;
    if n == 0 && size == 0 && (data.is_null() || data == "") {
        return Ok(Vec::new());
    }
    let payload = data
        .as_str()
        .filter(|s| !s.is_empty() && s.len() == size && n > 0)
        .ok_or_else(|| invalid("DACP 聚合结果字节数不符，请分批查询"))?;
    let types = (0..columns.len())
        .map(|i| field(&format!("__rd_type_{i}")))
        .collect::<Result<Vec<_>>>()?;
    let mut rows = vec![Value::Null; n];
    let mut seen = 0;
    for record in payload.split(RS) {
        let mut parts = record.split(US);
        let slot = parts
            .next()
            .and_then(|s| s.parse::<usize>().ok())
            .and_then(|i| i.checked_sub(1))
            .and_then(|i| rows.get_mut(i))
            .filter(|v| v.is_null())
            .ok_or_else(|| invalid("DACP 行号重复或越界"))?;
        let mask = parts
            .next()
            .filter(|s| s.len() == columns.len())
            .ok_or_else(|| invalid("DACP 返回的 NULL 标记不完整"))?
            .as_bytes();
        let mut obj = Map::with_capacity(columns.len());
        for (i, name) in columns.iter().enumerate() {
            let text = parts.next().ok_or_else(|| invalid("DACP 返回行缺少字段"))?;
            obj.insert((*name).to_string(), cell(text, mask[i], types[i])?);
        }
        if parts.next() != Some("0") || parts.next().is_some() {
            return Err(invalid("DACP 列数或结束标记不完整"));
        }
        *slot = Value::Object(obj);
        seen += 1;
    }
    if seen != n {
        return Err(invalid("DACP 聚合结果行数不完整"));
    }
    Ok(rows)
}

fn targets<'a>(market: &'a str, env: &'a str) -> Vec<(&'a str, &'a str)> {
    let mut result = vec![(market, env)];
    if MARKETS.contains(&market) && matches!(env, "prod" | "dev") {
        let other = if env == "prod" { "dev" } else { "prod" };
        result.push((market, other));
        for candidate in MARKETS.into_iter().filter(|m| *m != market) {
            result.extend([(candidate, env), (candidate, other)]);
        }
    }
    result
}

fn request(template: &Value, market: &str, env: &str, sql: String) -> Value {
    let mut body = template.clone();
    body["dsName"] = json!(market);
    body["env"] = json!(env);
    body["runSql"] = Value::String(sql);
    body["reqKey"] = json!(uuid::Uuid::new_v4().to_string());
    // Only the metadata or a single envelope crosses the preview API.
    body["limit"] = json!(1);
    body
}

async fn fetch_with<F, Fut, Check, Status>(
    body: Value,
    sql: String,
    direct_preview: bool,
    mut send: F,
    mut check_session: Check,
) -> Result<Value>
where
    F: FnMut(Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
    Check: FnMut() -> Status,
    Status: Future<Output = Result<()>>,
{
    let query = workflow_sql::read_only(&sql, false)?;
    let limit = row_limit(&body["limit"])?;
    let selected = body["dsName"].as_str().unwrap_or_default();
    let preferred = body["env"].as_str().unwrap_or("prod");
    let candidates = targets(selected, preferred);
    let mut messages = Vec::new();
    for (i, &(market, env)) in candidates.iter().enumerate() {
        // Restart metadata and payload together. Never reuse the previous
        // schema after failover or merge partial results across environments.
        let attempt = async {
            if direct_preview {
                let mut page = request(&body, market, env, query.source.to_string());
                page["limit"] = json!(limit.min(100));
                return send(page).await;
            }
            let meta_sql = format!(
                "SELECT * FROM (\n{}\n) AS __dacp_metadata LIMIT 0",
                query.source
            );
            let metadata = send(request(&body, market, env, meta_sql)).await?;
            let names = columns(&metadata)?;
            let packed = packed_query(&query, &names, limit)?;
            let page = send(request(&body, market, env, packed)).await?;
            let rows = unpack(&page, &names, limit)?;
            let mut output = json!({"columns":names, "rowCount":rows.len()});
            output["rows"] = Value::Array(rows);
            Ok::<Value, TransportError>(output)
        }
        .await;
        match attempt {
            Ok(mut output) => {
                output["sql"] = Value::String(sql);
                if i > 0 {
                    let label = if env == "prod" { "生产" } else { "开发" };
                    messages.push(format!("已切换至 {market}（{label}）"));
                    output["_logs"] = json!(messages);
                    output["dsName"] = json!(market);
                    output["env"] = json!(env);
                }
                return Ok(output);
            }
            Err(mut error) if error.code == "dacp_connection_closed" => {
                check_session().await?;
                if i + 1 == candidates.len() {
                    error.message = format!(
                        "DACP 登录有效，{} 个集市环境的连接均已关闭，请稍后重试",
                        candidates.len()
                    );
                    return Err(error);
                }
                messages.push(format!("{market}（{env}）连接已关闭"));
            }
            Err(mut error) => {
                if i > 0 && error.code != "dacp_auth_required" {
                    error.message =
                        format!("切换至 {market}（{env}）后查询失败，{}", error.message);
                }
                return Err(error);
            }
        }
    }
    unreachable!("targets always includes the requested connection")
}

pub(crate) async fn fetch(credential: &str, body: Value, sql: String) -> Result<Value> {
    fetch_mode(credential, body, sql, false).await
}

pub(crate) async fn fetch_mode(
    credential: &str,
    body: Value,
    sql: String,
    direct_preview: bool,
) -> Result<Value> {
    fetch_with(
        body,
        sql,
        direct_preview,
        |body| fetch_dacp_page(credential, body),
        || check_dacp_session(credential),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    #[tokio::test]
    async fn ordinary_preview_sends_only_the_original_query() {
        let result = fetch_with(
            original(),
            "SELECT 1 AS id".into(),
            true,
            |body| {
                assert_eq!(body["runSql"], "SELECT 1 AS id");
                assert!(body["limit"].as_u64().unwrap() <= 100);
                ready(Ok(json!({"rows":[{"id":1}]})))
            },
            || ready(Ok(())),
        )
        .await
        .unwrap();
        assert_eq!(result["rows"][0]["id"], 1);
    }

    fn page(payload: &str, n: usize) -> Value {
        json!({"rows":[{"__dacp_payload":payload,"__dacp_rows":n,"__dacp_bytes":payload.len(),
            "__dacp_collisions":0,"__dacp_oversize":0,"__dacp_format":FORMAT,
            "__rd_type_0":"0001","__rd_type_1":12,"__rd_type_2":true}]})
    }

    #[test]
    fn typed_records_preserve_whitespace_order_null_and_empty() {
        let data = "2\x1f000\x1f 贵|阳\n \x1f12\x1ff\x1f0\x1e1\x1f011\x1f\x1f\x1f\x1f0";
        let names = ["地区", "数", "布尔"];
        let rows = unpack(&page(data, 2), &names, 2).unwrap();
        assert_eq!(
            rows,
            json!([{"地区":"","数":null,"布尔":null},{"地区":" 贵|阳\n ","数":12,"布尔":false}])
                .as_array()
                .unwrap()
                .clone()
        );
        let n = page("", 0);
        assert!(unpack(&n, &names, 1).unwrap().is_empty());
        let mut p = page(data, 2);
        p["rows"][0]["__dacp_bytes"] = json!(data.chars().count());
        assert!(unpack(&p, &names, 2).is_err());
        for field in [
            "__dacp_oversize",
            "__dacp_collisions",
            "__dacp_format",
            "__dacp_rows",
        ] {
            let mut p = page(data, 2);
            p["rows"][0][field] = json!(1);
            assert!(unpack(&p, &names, 2).is_err());
        }
        for broken in [
            data.replace("2\x1f", "1\x1f"),
            data.replace("011", "0111"),
            data.replace("12\x1f", "bad\x1f"),
            data.replace("000", "aaa"),
            data.replace("000", "100"),
            data.replace("\x1f0\x1e", "\x1f1\x1e"),
            data.replace('\x1e', ""),
        ] {
            assert!(unpack(&page(&broken, 2), &names, 2).is_err());
        }
        assert!(unpack(&page(data, 2), &names, 1).is_err());
        assert!(columns(&json!({"columns":["n","N"]})).is_err());
    }

    #[test]
    fn exact_default_limit_is_complete_and_ordered() {
        use std::fmt::Write;
        let mut data = String::new();
        for i in (1..=DEFAULT_ROWS).rev() {
            if i != DEFAULT_ROWS {
                data.push(RS);
            }
            write!(data, "{i}{US}000{US}0001{US}{i}{US}t{US}0").unwrap();
        }
        let p = page(&data, DEFAULT_ROWS);
        let rows = unpack(&p, &["id", "n", "b"], row_limit(&Value::Null).unwrap()).unwrap();
        assert_eq!(rows.len(), 100_000);
        assert!(
            rows.iter()
                .enumerate()
                .all(|(i, r)| r["n"] == i + 1 && r["id"] == "0001" && r["b"] == true)
        );
        assert!(unpack(&p, &["id", "n", "b"], DEFAULT_ROWS - 1).is_err());
        assert_eq!(row_limit(&json!("100000")).unwrap(), DEFAULT_ROWS);
        assert!(row_limit(&json!(0)).is_err());
        assert!(row_limit(&json!(1_000_001)).is_err());
    }

    fn closed() -> TransportError {
        TransportError::validation("dacp_connection_closed", "The connection is closed")
    }
    fn original() -> Value {
        json!({"dsName":MARKETS[1],"dsSchema":"gz999","teamName":"team","env":"prod","runEnv":"METADB"})
    }

    #[tokio::test]
    async fn retries_only_on_confirmed_closed_and_restarts_metadata() {
        let mut calls = Vec::new();
        let mut keys = HashSet::new();
        let mut checks = 0;
        let result = fetch_with(
            original(),
            "SELECT 1 AS id".into(),
            false,
            |body| {
                let sql = body["runSql"].as_str().unwrap();
                let pack = sql.contains("LISTAGG");
                assert!(keys.insert(body["reqKey"].as_str().unwrap().to_string()));
                assert_eq!(body["limit"], 1);
                assert_eq!(body["teamName"], "team");
                assert_eq!(body["runEnv"], "METADB");
                calls.push((body["dsName"].clone(), body["env"].clone(), pack));
                ready(if pack && calls.len() == 8 {
                    assert!(sql.contains("LIMIT 100001"));
                    assert!(sql.contains("E'\\036'") && sql.contains("E'\\037'"));
                    assert!(sql.contains("INSTRB(") && !sql.contains("WITHIN GROUP"));
                    Ok(page("1\x1f0\x1f0001\x1f0", 1))
                } else if matches!(calls.len(), 1 | 7) {
                    assert!(sql.ends_with("LIMIT 0"));
                    Ok(json!({"columns":["id"]}))
                } else {
                    Err(closed())
                })
            },
            || {
                checks += 1;
                ready(Ok(()))
            },
        )
        .await;
        let result = result.unwrap();
        assert_eq!(result["rows"][0]["id"], "0001");
        assert_eq!(result["dsName"], MARKETS[2]);
        assert_eq!(result["env"], "dev");
        assert_eq!(checks, 5);
        assert_eq!(calls.len(), 8);
        assert_eq!(calls[0], (json!(MARKETS[1]), json!("prod"), false));
        assert_eq!(calls[1], (json!(MARKETS[1]), json!("prod"), true));
        assert_eq!(calls[2], (json!(MARKETS[1]), json!("dev"), false));
    }

    #[tokio::test]
    async fn authentication_permission_or_invalid_data_never_fail_over() {
        for reason in [
            "dacp_auth_required",
            "dacp_team_permission_denied",
            "dacp_incomplete_result",
            "dacp_sql_failed",
            "dacp_connection_closed",
        ] {
            let (mut calls, mut checks) = (0, 0);
            let result = fetch_with(
                original(),
                "SELECT 1".into(),
                false,
                |_| {
                    calls += 1;
                    ready(Err(TransportError::validation(reason, "错误")))
                },
                || {
                    checks += 1;
                    ready(Err(TransportError::validation(
                        "dacp_auth_required",
                        "凭据已失效",
                    )))
                },
            )
            .await;
            assert_eq!(calls, 1);
            assert_eq!(checks, usize::from(reason == "dacp_connection_closed"));
            assert_eq!(
                result.unwrap_err().code,
                if checks == 1 {
                    "dacp_auth_required"
                } else {
                    reason
                }
            );
        }
        assert_eq!(targets("unrelated", "prod"), vec![("unrelated", "prod")]);
        assert_eq!(
            targets(MARKETS[2], "dev")
                .into_iter()
                .collect::<HashSet<_>>()
                .len(),
            6
        );
    }
}
