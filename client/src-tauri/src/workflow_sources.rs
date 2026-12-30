use super::{invalid, string};
use crate::{collector::api_request_collector, error::Result, transport::AppState};
use calamine::{Data, Reader, open_workbook_auto};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

pub(super) fn table_path(config: &Value) -> Result<String> {
    let mut url = url::Url::parse("http://localhost/api/v1/datasets").unwrap();
    let mut segments = url.path_segments_mut().unwrap();
    for part in [
        string(config, "datasetId"),
        "tables",
        string(config, "table"),
    ] {
        if part.trim().is_empty() || part == "." || part == ".." || part.contains(['/', '\\']) {
            return Err(invalid("请选择数据库和数据表"));
        }
        segments.push(part);
    }
    drop(segments);
    Ok(url.path().to_owned())
}

pub(super) async fn system(state: &AppState, config: &Value) -> Result<Value> {
    let connections =
        api_request_collector(state, "GET", "/api/v1/data-connections".into(), None, None).await?;
    let connection = connections["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["id"].as_str() == Some(string(config, "connectionId")))
        .ok_or_else(|| invalid("请选择当前账号可用的数据库连接"))?;
    let dataset = connection["datasetId"]
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        })
        .ok_or_else(|| invalid("连接绑定的数据库无效"))?;
    if config["mode"] == "sql" {
        let sql = string(config, "sql").trim();
        if sql.is_empty() {
            return Err(invalid("请输入查询 SQL"));
        }
        return query_sql(|offset| {
            let mut request = json!({"sql":sql,"workflowOffset":offset});
            if config["params"].is_object() {
                request["params"] = config["params"].clone();
            }
            api_request_collector(
                state,
                "POST",
                format!("/api/v1/datasets/{dataset}/sql:query"),
                Some(request),
                None,
            )
        })
        .await;
    }
    query_table(
        &json!({"datasetId":dataset,"table":config["table"]}),
        |method, path, body| api_request_collector(state, method, path, body, None),
    )
    .await
}

// Both controlled SQL and table reads can span many server pages. A change
// in the result size or projection must not silently produce a partial sync.
#[derive(Default)]
struct Pages {
    rows: Vec<Value>,
    total: Option<u64>,
}

impl Pages {
    fn append(&mut self, page: &mut Value) -> Result<bool> {
        let count = page["total"]
            .as_u64()
            .ok_or_else(|| invalid("系统数据源未返回总行数"))?;
        if self.total.is_some_and(|previous| previous != count) {
            return Err(invalid("读取期间数据表行数发生变化，请重试"));
        }
        self.total = Some(count);
        let batch = page["rows"]
            .as_array_mut()
            .ok_or_else(|| invalid("系统数据源未返回行数组"))?;
        let done = (self.rows.len() + batch.len()) as u64;
        if done > count || done < count && batch.is_empty() {
            return Err(invalid("系统数据源分页结果不完整"));
        }
        if self.rows.is_empty() {
            self.rows = std::mem::take(batch);
        } else {
            self.rows.append(batch);
        }
        Ok(done == count)
    }

    fn finish(self, columns: &[&str]) -> Value {
        let mut output = json!({"columns":columns,"rowCount":self.rows.len(),"total":self.total});
        output["rows"] = Value::Array(self.rows);
        output
    }
}

async fn query_sql<F, Fut>(mut fetch: F) -> Result<Value>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    let mut pages = Pages::default();
    let mut fields = Value::Null;
    loop {
        let offset = pages.rows.len();
        let mut page = fetch(offset).await?;
        if page["workflowOffset"].as_u64() != Some(offset as u64) {
            return Err(invalid("系统数据源未确认 SQL 分页位置，请核对服务端版本"));
        }
        if offset == 0 {
            fields = page.get_mut("fields").map(Value::take).unwrap_or_default();
        } else if page["fields"] != fields {
            return Err(invalid("读取期间 SQL 查询字段发生变化，请重试"));
        }
        if pages.append(&mut page)? {
            break;
        }
    }
    let names = column_names(&fields)?;
    Ok(pages.finish(&names))
}

fn column_names(fields: &Value) -> Result<Vec<&str>> {
    fields
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("数据表缺少字段定义"))?
        .iter()
        .map(|field| {
            field["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("数据表字段名无效"))
        })
        .collect()
}

async fn query_table<F, Fut>(config: &Value, mut fetch: F) -> Result<Value>
where
    F: FnMut(&'static str, String, Option<Value>) -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    let path = table_path(config)?;
    let schema = fetch("GET", format!("{path}/schema"), None).await?;
    let columns = column_names(&schema["fields"])?;
    let order: Vec<_> = columns
        .iter()
        .map(|name| json!({"field":name,"direction":"asc"}))
        .collect();
    let mut pages = Pages::default();
    loop {
        let offset = pages.rows.len();
        // A limit of zero uses the server's configured page size.
        let mut page = fetch(
            "POST",
            format!("{path}/query"),
            Some(json!({
                "fields":columns,"orderBy":order,"offset":offset,"limit":0
            })),
        )
        .await?;
        if pages.append(&mut page)? {
            break;
        }
    }
    Ok(pages.finish(&columns))
}

pub(super) fn input_files(kind: &str, config: &Value) -> Result<Vec<PathBuf>> {
    let path = Path::new(string(config, "path"));
    if !path.is_absolute() {
        return Err(invalid("请输入文件绝对路径"));
    }
    let parent = path.parent().ok_or_else(|| invalid("文件路径缺少目录"))?;
    let name = path
        .file_name()
        .and_then(|p| p.to_str())
        .ok_or_else(|| invalid("文件路径缺少文件名"))?;
    let extensions: &[&str] = match kind {
        "spreadsheet-source" => &["xls", "xlsx"],
        "text-source" => &["csv", "tsv", "txt"],
        "json-source" => &["json"],
        _ => return Err(invalid("文件数据源类型无效")),
    };
    let mut paths = Vec::new();
    if path.is_file() {
        paths.push(path.to_owned());
    } else {
        let pattern = glob::Pattern::new(name).map_err(|e| invalid(e.to_string()))?;
        let options = glob::MatchOptions {
            case_sensitive: !cfg!(windows),
            ..Default::default()
        };
        for entry in
            std::fs::read_dir(parent).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    crate::error::TransportError::validation("source_file_missing", format!("未找到目录：{}", parent.display()))
                } else {
                    invalid(format!("{}：{e}", parent.display()))
                }
            })?
        {
            let file = entry.map_err(|e| invalid(e.to_string()))?.path();
            if file.is_file()
                && pattern.matches_with(&file.file_name().unwrap().to_string_lossy(), options)
                && extensions.contains(
                    &file
                        .extension()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_ascii_lowercase()
                        .as_str(),
                )
            {
                paths.push(file);
            }
        }
    }
    paths.sort();
    if paths.is_empty() {
        return Err(crate::error::TransportError::validation(
            "source_file_missing", format!("未找到输入文件：{}", path.display()),
        ));
    }
    if paths.iter().any(|p| {
        !extensions.contains(
            &p.extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase()
                .as_str(),
        )
    }) {
        return Err(invalid(format!("此数据源支持 {}", extensions.join("、"))));
    }
    Ok(paths)
}

pub(super) fn cell_value(cell: &Data) -> Result<Value> {
    Ok(match cell {
        Data::Int(v) => json!(v),
        Data::Float(v) => json!(v),
        Data::Bool(v) => json!(v),
        Data::Empty => Value::Null,
        Data::DateTime(v) => json!(
            v.as_datetime()
                .map(|d| d.to_string())
                .unwrap_or_else(|| v.to_string())
        ),
        Data::Error(e) => return Err(invalid(format!("Excel 单元格错误：{e}"))),
        other => json!(other.to_string()),
    })
}

pub(super) enum FileSource {
    Ready(Value),
    Parse(Value),
}

pub(super) fn prepare_file_source(kind: &str, mut config: Value) -> Result<FileSource> {
    let mut paths = input_files(kind, &config)?;
    if config["latest"]==true {
      paths.sort_by_key(|p| p.metadata().and_then(|m|m.modified()).ok());
      paths=paths.into_iter().rev().take(1).collect();
    }
    if config["pathsOnly"] == true {
        return Ok(FileSource::Ready(
            json!({"files":paths,"rows":[],"columns":[],"rowCount":0}),
        ));
    }
    if kind != "spreadsheet-source" {
        config["files"] = json!(paths);
        return Ok(FileSource::Parse(config));
    }
    let header = config
        .get("headerRow")
        .map_or(Some(1), Value::as_u64)
        .filter(|n| *n > 0)
        .ok_or_else(|| invalid("表头行号必须是正整数"))?;
    let mut columns = Vec::<String>::new();
    let mut rows = Vec::new();
    for path in &paths {
        let mut book =
            open_workbook_auto(path).map_err(|e| invalid(format!("{}：{e}", path.display())))?;
        let sheet = config["sheet"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| book.sheet_names().first().cloned())
            .ok_or_else(|| invalid("工作簿没有工作表"))?;
        let range = book
            .worksheet_range(&sheet)
            .map_err(|e| invalid(format!("{} / {sheet}：{e}", path.display())))?;
        let first = range.start().ok_or_else(|| invalid("工作表为空"))?.0 as u64 + 1;
        let mut records = range.rows().skip(
            header
                .checked_sub(first)
                .ok_or_else(|| invalid("指定表头行为空"))? as usize,
        );
        let names = records
            .next()
            .ok_or_else(|| invalid("表头超出工作表范围"))?
            .iter()
            .map(|cell| cell.to_string().trim().to_owned())
            .collect::<Vec<_>>();
        if names.iter().any(String::is_empty)
            || names.iter().collect::<HashSet<_>>().len() != names.len()
        {
            return Err(invalid("Excel 表头为空或重复"));
        }
        if !columns.is_empty() && columns != names {
            return Err(invalid("匹配到的工作表列名不一致"));
        }
        columns = names;
        for record in records.filter(|r| r.iter().any(|v| *v != Data::Empty)) {
            let mut row = serde_json::Map::new();
            for (key, cell) in columns.iter().zip(record) {
                row.insert(key.clone(), cell_value(cell)?);
            }
            rows.push(Value::Object(row));
        }
    }
    let mut output = json!({"files":paths,"columns":columns,"rowCount":rows.len()});
    output["rows"] = Value::Array(rows);
    Ok(FileSource::Ready(output))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_dated_input_paths_for_all_file_sources() {
        let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test");
        let root = tests.join("runtime").join(uuid::Uuid::new_v4().to_string());
        let day = root.join("2026-12-01");
        std::fs::create_dir_all(&day).unwrap();
        for (kind, ext) in [
            ("spreadsheet-source", "xlsx"),
            ("text-source", "csv"),
            ("json-source", "json"),
        ] {
            let file = day.join(format!("日报_20261201_20261130_A.{ext}"));
            std::fs::File::create(&file).unwrap();
            let pattern = format!("日报_${{taskid}}_${{pdtaskid}}_*.{ext}");
            let config = json!({"path":root.join("${taskdate}").join(pattern),"pathsOnly":true});
            let config = super::super::resolve(&config, &Default::default(), "2026-12-01").unwrap();
            let FileSource::Ready(output) = prepare_file_source(kind, config).unwrap() else {
                panic!("expected resolved input paths");
            };
            assert_eq!(output["files"], json!([file]));
            std::fs::remove_file(file).unwrap();
        }
        std::fs::remove_dir(day).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
    #[test]
    fn reads_xls_and_xlsx_with_named_sheet_and_physical_header_row() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/client/fixtures/workflow-sources");
        for ext in ["xls", "xlsx", "xls*"] {
            let config =
                json!({"path":base.join(format!("sheet.{ext}")),"sheet":"明细","headerRow":2});
            let FileSource::Ready(result) =
                prepare_file_source("spreadsheet-source", config.clone()).unwrap()
            else {
                panic!("missing sheet")
            };
            let row = &result["rows"][0];
            assert_eq!(row["城市"], "贵阳");
            assert_eq!(row["数量"].as_f64(), Some(42.0));
            assert_eq!(row["启用"], true);
            assert_eq!(result["columns"], json!(["城市", "数量", "启用"]));
            assert_eq!(result["rowCount"], if ext == "xls*" { 2 } else { 1 });
            let mut invalid_sheet = config;
            invalid_sheet["sheet"] = json!("缺失");
            assert!(prepare_file_source("spreadsheet-source", invalid_sheet).is_err());
        }
        assert!(
            prepare_file_source("text-source", json!({"path":base.join("sheet.xls")})).is_err()
        );
    }

    #[tokio::test]
    async fn sql_requires_confirmed_pages_and_consistent_count_and_fields() {
        use std::future::ready;
        let page = |offset: usize| {
            json!({"workflowOffset":offset,"fields":[{"name":"id"}],"total":3,
            "rows":if offset==0 {json!([{"id":"001"},{"id":"002"}])}else{json!([{"id":"003"}])}})
        };
        let result = query_sql(|offset| ready(Ok(page(offset)))).await.unwrap();
        assert_eq!(result["rowCount"], 3);
        assert_eq!(result["rows"][2]["id"], "003");
        for field in ["workflowOffset", "total", "fields", "rows"] {
            let result = query_sql(|offset| {
                let mut batch = page(offset);
                if offset > 0 {
                    batch[field] = match field {
                        "workflowOffset" => json!(0),
                        "total" => json!(4),
                        "fields" => json!([{"name":"other"}]),
                        _ => json!([]),
                    };
                }
                ready(Ok(batch))
            })
            .await;
            assert!(result.is_err());
        }
        assert!(
            query_sql(|_| ready(Ok(json!({"total":2,"rows":[1,2]}))))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn system_source_reads_all_pages_through_the_selected_table() {
        let config = json!({"datasetId":"db","table":"业务表"});
        let mut calls = Vec::new();
        let result=query_table(&config,|method,path,body|{
            calls.push((method,path.clone()));
            let value=if method=="GET"{json!({"fields":[{"name":"编号"}]})}else{
                let body=body.unwrap();
                assert_eq!(body["orderBy"][0]["field"],"编号");
                let offset=body["offset"].as_u64().unwrap();
                json!({"total":3,"rows":if offset==0 {json!([{"编号":"001"},{"编号":"002"}])} else {assert_eq!(offset,2);json!([{"编号":"003"}])}})
            };
            std::future::ready(Ok(value))
        }).await.unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(
            calls[1].1,
            "/api/v1/datasets/db/tables/%E4%B8%9A%E5%8A%A1%E8%A1%A8/query"
        );
        assert_eq!(result["rowCount"], 3);
        assert_eq!(result["rows"][2]["编号"], "003");
    }
}
