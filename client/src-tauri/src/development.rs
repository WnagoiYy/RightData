use super::{
    AppState, DacpManager, DateVariables, Duration, OffsetDateTime, Path, PathBuf, Result, Value,
    collector, invalid, json, sources, string,
};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs};
#[path = "development_components.rs"]
mod components;
#[path = "development_monitor.rs"]
mod monitor;
#[path = "development_dates.rs"]
mod dates;
#[path = "development_script.rs"]
mod script;
#[path = "development_import.rs"]
mod import;
#[path = "development_engine.rs"]
pub(crate) mod engine;
fn io_error(err: impl std::fmt::Display) -> crate::error::TransportError {
    invalid(err.to_string())
}
static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static CANCEL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
fn db(root: &Path) -> Result<Connection> {
    fs::create_dir_all(root).map_err(io_error)?;
    let db = Connection::open(root.join("development.sqlite")).map_err(io_error)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL,slot INTEGER);CREATE TABLE IF NOT EXISTS logs(id TEXT PRIMARY KEY,task TEXT,day TEXT,ts INTEGER,body TEXT);CREATE INDEX IF NOT EXISTS log_days ON logs(task,day,ts);CREATE INDEX IF NOT EXISTS logs_ts ON logs(ts);CREATE TRIGGER IF NOT EXISTS trim_logs AFTER INSERT ON logs BEGIN DELETE FROM logs WHERE ts<unixepoch()-2592000;END;").map_err(io_error)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS empty_periods(task TEXT,day TEXT,signature TEXT NOT NULL,PRIMARY KEY(task,day));CREATE TRIGGER IF NOT EXISTS remove_empty_periods AFTER DELETE ON tasks BEGIN DELETE FROM empty_periods WHERE task=OLD.id; END;").map_err(io_error)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS schedule_done(task TEXT PRIMARY KEY, today TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS reset_schedule AFTER UPDATE OF body ON tasks BEGIN DELETE FROM schedule_done WHERE task=OLD.id; END;
        CREATE TRIGGER IF NOT EXISTS delete_schedule AFTER DELETE ON tasks BEGIN DELETE FROM schedule_done WHERE task=OLD.id; END;").map_err(io_error)?;
    Ok(db)
}
fn list(root: &Path, logs: bool) -> Result<Vec<Value>> {
    let db = db(root)?;
    let mut stmt = db
        .prepare(if logs {
            "SELECT body FROM logs ORDER BY ts DESC,rowid DESC LIMIT 3000"
        } else {
            "SELECT body FROM tasks ORDER BY rowid DESC"
        })
        .map_err(io_error)?;
    let values = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(io_error)?;
    values
        .map(|v| serde_json::from_str(&v.map_err(io_error)?).map_err(io_error))
        .collect()
}
async fn allowed(state: &AppState, log: bool) -> Result<()> {
    let menus =
        collector::api_request_collector(state, "GET", "/api/v1/menus".into(), None, None).await?;
    if menus["systemItems"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|m| m["page"] == "development" || log && m["page"] == "collection-log")
    {
        Ok(())
    } else {
        Err(invalid("没有数据开发菜单权限"))
    }
}
fn components_dir(root: &Path) -> PathBuf {
    root.parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("components/duckdb")
        .join(components::VERSION)
}
fn day_str(date: time::Date, job: &Value) -> String {
    let iso = super::iso_date(date);
    match string(job, "periodFormat") {
        "iso" => iso,
        "month" => iso[..7].replace('-', "").to_owned(),
        _ => iso.replace('-', ""),
    }
}
fn date_window(job: &Value, request: &Value, today: time::Date) -> Result<Vec<time::Date>> {
    let date = |key: &str| super::parse_date(string(request, key));
    let end = if !string(request, "end").is_empty() {
        date("end")?
    } else {
        super::scheduled_date(&job["schedule"], today).ok_or_else(|| invalid("账期无效"))?
    };
    let start = if !string(request, "start").is_empty() {
        date("start")?
    } else {
        let n = if job["mode"] == "partition" {
            job["days"].as_i64().unwrap_or(10).clamp(1, 366)
        } else {
            1
        };
        end.checked_sub(Duration::days(n - 1))
            .ok_or_else(|| invalid("日期越界"))?
    };
    let span = (end - start).whole_days();
    if !(0..366).contains(&span) {
        return Err(invalid("补数范围为 1 至 366 天"));
    }
    let mut days = Vec::new();
    for i in 0..=span {
        let day = start + Duration::days(i);
        if job["periodFormat"] != "month"
            || day == end
            || day.next_day().is_some_and(|d| d.month() != day.month())
        {
            days.push(day)
        }
    }
    Ok(days)
}
fn files(config: &Value, preview: bool) -> Result<Value> {
    let excel = string(config, "path").to_lowercase().ends_with(".xls")
        || string(config, "path").to_lowercase().ends_with(".xlsx");
    if excel {
        if let sources::FileSource::Ready(v) =
            sources::prepare_file_source("spreadsheet-source", config.clone())?
        {
            return Ok(v);
        }
    }
    let mut rows = vec![];
    let mut names: Vec<String> = vec![];
    let mut paths = sources::input_files("text-source", config)?;
    if config["latest"] == true {
        paths.sort_by_key(|p| p.metadata().and_then(|x| x.modified()).ok());
        paths = paths.into_iter().rev().take(1).collect()
    }
    for path in paths {
        let sep = match string(config, "delimiter") {
            "" if path.extension().is_some_and(|s| s == "tsv") => b'\t',
            "" => b',',
            "\\t" => b'\t',
            s if s.len() == 1 => s.as_bytes()[0],
            _ => return Err(invalid("分隔符需要一个字符")),
        };
        let file = fs::File::open(path).map_err(io_error)?;
        if file.metadata().map_err(io_error)?.len() == 0 {
            continue;
        }
        let reader: Box<dyn std::io::Read> = match string(config, "encoding") {
            "GBK" | "GB18030" => {
                let mut bytes = vec![];
                std::io::Read::read_to_end(&mut std::io::BufReader::new(file), &mut bytes)
                    .map_err(io_error)?;
                let (data, _, bad) = encoding_rs::GB18030.decode(&bytes);
                if bad {
                    return Err(invalid("文本编码不匹配"));
                }
                Box::new(std::io::Cursor::new(data.into_owned().into_bytes()))
            }
            _ => Box::new(file),
        };
        let mut parser = csv::ReaderBuilder::new()
            .delimiter(sep)
            .has_headers(false)
            .from_reader(reader);
        let mut iter = parser
            .records()
            .skip(config["headerRow"].as_u64().unwrap_or(1).max(1) as usize - 1);
        let cols = iter
            .next()
            .ok_or_else(|| invalid("缺少表头"))?
            .map_err(io_error)?
            .iter()
            .map(|s| s.trim().to_owned())
            .collect::<Vec<_>>();
        if cols.iter().any(String::is_empty)
            || cols.iter().collect::<HashSet<_>>().len() != cols.len()
            || (!names.is_empty() && names != cols)
        {
            return Err(invalid("请核对文件表头，字段不能为空、重复或不一致"));
        }
        names = cols;
        for row in iter {
            let fields = row.map_err(io_error)?;
            rows.push(Value::Object(
                names
                    .iter()
                    .cloned()
                    .zip(fields.iter().map(|s| json!(s)))
                    .collect(),
            ));
            if preview && rows.len() == 100 {
                break;
            }
            if rows.len() > 100000 {
                return Err(invalid("直传超过 10 万行，请按日期拆分或使用本地 SQL 加工"));
            }
        }
        if preview && rows.len() == 100 {
            break;
        }
    }
    let mut out = json!({"columns":names,"rowCount":rows.len()});
    out["rows"] = Value::Array(rows);
    Ok(out)
}
// One period produces one batch. Never send a partial source set to write_dataset.
fn merge_sources(inputs: Vec<Value>) -> Result<Value> {
    let mut rows = Vec::new();
    if inputs.is_empty() {
        return Err(invalid("请添加数据源"));
    }
    let mut columns = json!([]);
    let mut expected = HashSet::new();
    for mut data in inputs {
        let alias = string(&data, "alias").to_owned();
        let Value::Array(mut batch) = data["rows"].take() else {
            return Err(invalid(format!("{alias}：无效数据")));
        };
        if batch.is_empty() {
            if columns.as_array().is_some_and(Vec::is_empty) && data["columns"].is_array() {
                columns = data["columns"].take();
            }
            continue;
        }
        if rows.len() + batch.len() > 100000 {
            return Err(invalid("同一账期合并超过 10 万行，请缩小查询范围"));
        }
        if rows.is_empty() {
            let first = batch[0].as_object().ok_or_else(|| invalid("无效记录"))?;
            expected.extend(first.keys().cloned());
            columns = data["columns"].take();
            if columns.as_array().is_none_or(Vec::is_empty) {
                columns = json!(first.keys().collect::<Vec<_>>());
            }
        }
        if batch.iter().any(|row| {
            row.as_object().is_none_or(|obj| {
                obj.len() != expected.len() || obj.keys().any(|k| !expected.contains(k))
            })
        }) {
            return Err(invalid(format!(
                "{alias}：字段与首个数据源不一致，本账期未写入"
            )));
        }
        rows.append(&mut batch);
    }
    let mut out = json!({"rowCount":rows.len(),"columns":columns});
    out["rows"] = Value::Array(rows);
    Ok(out)
}

fn check_value(data: &Value) -> Result<bool> {
    let rows = data["rows"]
        .as_array()
        .ok_or_else(|| invalid("检查结果缺少行数据"))?;
    if rows.len() > 1
        || data["columns"]
            .as_array()
            .is_some_and(|cols| cols.len() > 1)
    {
        return Err(invalid("每条检查 SQL 只能返回一行一列"));
    }
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let record = row
        .as_object()
        .filter(|r| r.len() == 1)
        .ok_or_else(|| invalid("检查结果必须为一列"))?;
    let cell = &record.values().next().unwrap();
    match cell {
        Value::Null => Ok(false),
        Value::Bool(flag) => Ok(*flag),
        Value::Number(n) => Ok(n.as_f64().is_some_and(|n| n > 0.0)),
        Value::String(text) => {
            let text = text.trim();
            if text.eq_ignore_ascii_case("true") {
                return Ok(true);
            }
            if text.eq_ignore_ascii_case("false") {
                return Ok(false);
            }
            text.parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .map(|v| v > 0.0)
                .ok_or_else(|| invalid("检查值应为数字或布尔值"))
        }
        _ => Err(invalid("检查值应为数字或布尔值")),
    }
}

fn waiting(reason: impl Into<String>) -> crate::error::TransportError {
    crate::error::TransportError::validation("development_waiting", reason)
}

async fn check_sources(
    state: &AppState,
    manager: &DacpManager,
    root: &Path,
    job: &Value,
    calendar: &DateVariables,
) -> Result<usize> {
    let mut count = 0;
    for source in job["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| matches!(string(s, "type"), "dacp" | "sql"))
    {
        let alias = string(source, "alias");
        let sql = calendar.sql(string(source, "checkSql")).map_err(|mut e| {
            e.message = format!("{alias} · 前置检查：{}", e.message);
            e
        })?;
        let statements = crate::workflow_sql::checks(&sql).map_err(|mut e| {
            e.message = format!("{alias} · 前置检查：{}", e.message);
            e
        })?;
        for (index, statement) in statements.iter().enumerate() {
            let label = format!("{alias} · 第 {} 条前置检查", index + 1);
            let result: Result<bool> = async {
                let data = if source["type"] == "dacp" {
                    let mut config = source.clone();
                    calendar.expand_values(&mut config)?;
                    config["sql"] = json!(statement);
                    config["limit"] = json!(2);
                    collector::run_dacp_mode(manager, state, config, true).await?
                } else {
                    let dir = components_dir(root);
                    components::ensure(&dir, statement.to_ascii_lowercase().contains("xlsx"))
                        .await?;
                    components::run(&dir, json!({"sql":statement,"preview":true,"check":true}))
                        .await?
                };
                check_value(&data)
            }
            .await;
            if !result.map_err(|mut e| {
                e.message = format!("{label}：{}", e.message);
                e
            })? {
                return Err(waiting(format!("{label}未通过，等待数据就绪")));
            }
            count += 1;
        }
    }
    Ok(count)
}

type Progress<'a> = Option<&'a tauri::ipc::Channel<Value>>;

fn report_progress(progress: Progress<'_>, day: &str, stage: &str) {
    if let Some(channel) = progress {
        let _ = channel.send(json!({"day":day, "stage":stage}));
    }
}

#[derive(Clone,Copy,PartialEq)]
enum CollectMode { Preview, Listagg, Import, Run }

async fn collect(
    state: &AppState,
    manager: &DacpManager,
    root: &Path,
    job: &Value,
    date: time::Date,
    mode: CollectMode,
    progress: Progress<'_>,
) -> Result<Value> {
    let preview = matches!(mode, CollectMode::Preview | CollectMode::Listagg);
    let calendar = DateVariables::new(date);
    let period = day_str(date, job);
    if mode == CollectMode::Run { monitor::stage(&period, "检查数据源"); }
    report_progress(progress, &period, "检查数据源");
    check_sources(state, manager, root, job, &calendar).await?;
    let sql = calendar.sql(string(job, "sql"))?;
    let mut inputs = Vec::new();
    for source in job["sources"].as_array().into_iter().flatten() {
        if !sql.trim().is_empty()
            && source["type"] == "dacp"
            && string(source, "sql").trim().is_empty()
            && job["sources"].as_array().map(Vec::len) == Some(1)
        {
            continue;
        }
        let alias = string(source, "alias");
        let stage = format!("正在采集 · {alias}");
        if mode == CollectMode::Run { monitor::stage(&period, &stage); }
        report_progress(progress, &period, &stage);
        let result: Result<Value> = async {
            if source["type"] == "script" {
                let data = script::run(state, manager, root, job, source, &calendar, preview).await?;
                return checked_script(data);
            }
            let mut config = source.clone();
            calendar.expand_values(&mut config)?;
            if matches!(string(source, "type"), "dacp" | "sql") && !has_query(string(source, "sql"))
            {
                return Err(invalid("请填写采集 SQL 或取消示例注释"));
            }
            let data = if source["type"] == "dacp" {
                config["sql"] = json!(calendar.sql(string(source, "sql"))?);
                collector::run_dacp_mode(manager, state, config, mode == CollectMode::Preview).await?
            } else if source["type"] == "sql" {
                let query = calendar.sql(string(source, "sql"))?;
                let dir = components_dir(root);
                components::ensure(&dir, query.to_ascii_lowercase().contains("xlsx")).await?;
                components::run(
                    &dir,
                    json!({"sql":query,"preview":preview && sql.trim().is_empty()}),
                )
                .await?
            } else if source["type"] == "file" {
                let quick = preview && sql.trim().is_empty();
                tokio::task::spawn_blocking(move || files(&config, quick))
                    .await
                    .map_err(io_error)??
            } else {
                return Err(invalid("未知数据源类型"));
            };
            Ok(data)
        }
        .await;
        let mut data = result.map_err(|mut e| {
            if e.code == "source_file_missing" {
                e = waiting(e.message);
            }
            e.message = format!("{alias}：{}", e.message);
            e
        })?;
        if !data["rows"].is_array() {
            return Err(invalid(format!("{alias}：缺少结果行")));
        }
        data["alias"] = source["alias"].clone();
        inputs.push(data);
    }
    if !sql.trim().is_empty() {
        let dir = components_dir(root);
        components::ensure(&dir, sql.to_ascii_lowercase().contains("xlsx")).await?;
        let mut request = json!({"sql":sql,"preview":preview});
        request["sources"] = Value::Array(inputs);
        inputs = vec![components::run(&dir, request).await?];
    }
    if mode == CollectMode::Run
        && inputs
            .iter()
            .any(|v| v["rows"].as_array().is_some_and(|r| !r.is_empty()))
    {
        let path = sources::table_path(job)?;
        let schema =
            collector::api_request_collector(state, "GET", format!("{path}/schema"), None, None)
                .await?;
        for data in &mut inputs {
            align_columns(data, job, &schema)?;
        }
    }
    let preview_read = inputs.iter().any(|v| v["previewRead"] == true);
    let mut result = merge_sources(inputs)?;
    if preview_read { result["previewRead"] = json!(true); }
    Ok(result)
}

// Only the query metadata preserves SELECT order. JSON object keys may be sorted.
fn align_columns(data: &mut Value, job: &Value, schema: &Value) -> Result<()> {
    if data["rows"].as_array().is_some_and(Vec::is_empty) {
        return Ok(());
    }
    let auto = job["mode"] == "partition" && job["addPeriod"] == true;
    let fields = schema["fields"]
        .as_array()
        .ok_or_else(|| invalid("无法读取目标表字段"))?;
    let targets: Vec<_> = fields
        .iter()
        .map(|f| string(f, "name"))
        .filter(|name| !auto || *name != string(job, "periodField"))
        .collect();
    if auto && targets.len() + 1 != fields.len() {
        return Err(invalid("目标表缺少指定的账期字段"));
    }
    if let Some(mapping) = job["importMapping"].as_array().filter(|m| !m.is_empty()) {
        let mut keys = Vec::new();
        for target in &targets {
            let src = mapping.iter().find(|m| string(m,"target")==*target).ok_or_else(||invalid("目标表结构已变化，请重新确认字段映射"))?;
            keys.push(string(src,"source"));
        }
        if keys.len()!=mapping.len() || keys.iter().collect::<HashSet<_>>().len()!=keys.len() {
            return Err(invalid("导入字段映射与目标表不匹配"));
        }
        for row in data["rows"].as_array_mut().ok_or_else(||invalid("缺少结果行"))? {
            let mut old=row.take();
            let mut output=serde_json::Map::new();
            for (key,target) in keys.iter().zip(&targets) {
                output.insert((*target).to_owned(),old.get_mut(*key).ok_or_else(||invalid(format!("缺少已映射字段 {key}")))?.take());
            }
            *row=Value::Object(output);
        }
        data["columns"]=json!(targets);
        return dates::convert(data,fields);
    }
    let columns = data["columns"].take();
    let names = columns
        .as_array()
        .ok_or_else(|| invalid("查询未返回字段顺序"))?;
    if names.len() != targets.len() {
        return Err(invalid(format!(
            "{} 查询返回 {} 列，目标表「{}」需要 {} 列",
            string(data, "alias"),
            names.len(),
            string(job, "table"),
            targets.len()
        )));
    }
    let keys = names
        .iter()
        .map(|v| v.as_str().ok_or_else(|| invalid("查询字段无效")))
        .collect::<Result<Vec<_>>>()?;
    if keys.iter().collect::<HashSet<_>>().len() != keys.len() {
        return Err(invalid("查询返回重名字段"));
    }
    for row in data["rows"]
        .as_array_mut()
        .ok_or_else(|| invalid("无效记录"))?
    {
        let obj = row.as_object_mut().ok_or_else(|| invalid("无效记录"))?;
        if obj.len() != keys.len() {
            return Err(invalid("查询行与返回字段不一致"));
        }
        let mut old = std::mem::take(obj);
        for (key, target) in keys.iter().zip(&targets) {
            let value = old
                .remove(*key)
                .ok_or_else(|| invalid("查询行缺少返回字段"))?;
            obj.insert((*target).to_owned(), value);
        }
    }
    data["columns"] = json!(targets);
    dates::convert(data, fields)
}

async fn counts(state: &AppState, job: &Value, days: &[time::Date]) -> Result<Value> {
    if job["mode"] != "partition" {
        return Ok(json!({}));
    }
    let dates: Vec<_> = days.iter().map(|d| day_str(*d, job)).collect();
    let data=collector::api_request_collector(state,"POST","/api/v1/collections/dates".into(),Some(json!({"datasetId":job["datasetId"],"table":job["table"],"field":job["periodField"],"dates":dates})),None).await?;
    Ok(data["counts"].clone())
}
fn period_rows(mut data: Value, job: &Value, date: time::Date) -> Result<Value> {
    let mut records = data["rows"].take();
    let rows = records
        .as_array_mut()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| invalid("查询无数据，已保留目标表原有记录"))?;
    if job["mode"] == "partition" && job["addPeriod"] == true {
        let key = string(job, "periodField");
        let period = day_str(date, job);
        for row in rows {
            let obj = row.as_object_mut().ok_or_else(|| invalid("无效记录"))?;
            obj.insert(key.into(), json!(period));
        }
    }
    Ok(records)
}
async fn run_day(
    state: &AppState,
    manager: &DacpManager,
    root: &Path,
    job: &Value,
    date: time::Date,
    run: &str,
    progress: Progress<'_>,
) -> Result<Value> {
    let data = tokio::select! {r=collect(state,manager,root,job,date,CollectMode::Run,progress)=>r?,_=async{while !CANCEL.load(std::sync::atomic::Ordering::Relaxed){tokio::time::sleep(std::time::Duration::from_millis(250)).await}}=>return Err(invalid("已取消采集"))};
    if data["rows"].as_array().is_some_and(Vec::is_empty) {
        // A valid empty batch must never reach replace/delete operations.
        return Ok(json!({"rowCount":0}));
    }
    let rows = period_rows(data, job, date)?;
    if manager.scope(state).await? != root {
        return Err(invalid("登录用户已变更"));
    }
    allowed(state, false).await?;
    let mut target = job.clone();
    target["period"] = json!(day_str(date, job));
    let identity = if job["mode"] == "append" {
        format!(
            "development:{}:{}:{}",
            string(job, "id"),
            day_str(date, job),
            hex::encode(Sha256::digest(serde_json::to_vec(&rows).map_err(io_error)?))
        )
    } else {
        run.to_owned()
    };
    if CANCEL.load(std::sync::atomic::Ordering::Relaxed) { return Err(invalid("已取消采集")); }
    monitor::stage(&day_str(date, job), "写入目标表");
    report_progress(progress, &day_str(date, job), "写入目标表");
    super::write_dataset(
        state,
        &target,
        rows,
        &identity,
        &super::iso_date(date),
        false,
    )
    .await
}
fn has_query(sql: &str) -> bool {
    sql.lines()
        .map(str::trim)
        .any(|line| !line.is_empty() && !line.starts_with("--"))
}

fn validate(job: &Value) -> Result<()> {
    if ["name", "table", "datasetId"]
        .iter()
        .any(|k| string(job, k).trim().is_empty())
    {
        return Err(invalid("请填写任务名称、目标库和目标表"));
    }
    if !matches!(
        string(job, "mode"),
        "partition" | "append" | "replace" | "upsert"
    ) {
        return Err(invalid("请选择写入方式"));
    }
    if job["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|s| s["type"] == "dacp" && s["limit"].as_u64().is_some_and(|n| n == 0 || n > 100000))
    {
        return Err(invalid("DACP 行数上限须在 1 到 100000 之间"));
    }
    if job["mode"] == "partition" && string(job, "periodField").trim().is_empty() {
        return Err(invalid("按日期覆盖需要账期字段"));
    }
    for src in job["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| matches!(string(s, "type"), "sql" | "dacp"))
    {
        let expanded = DateVariables::new(super::local_time(OffsetDateTime::now_utc()).date())
            .sql(string(src, "checkSql"))?;
        crate::workflow_sql::checks(&expanded)?;
    }
    for src in job["sources"].as_array().into_iter().flatten().filter(|s| s["type"] == "script") {
        script::validate(src)?;
    }
    if collector::reject_sensitive(job) {
        return Err(invalid("请勿保存凭据"));
    }
    if string(job, "sql").trim().is_empty() {
        let sources = job["sources"]
            .as_array()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| invalid("请添加数据源"))?;
        for src in sources {
            let field = match string(src, "type") {
                "dacp" | "sql" => "sql",
                "file" => "path",
                "script" => "script",
                _ => return Err(invalid("未知数据源类型")),
            };
            if string(src, field).trim().is_empty()
                || (field == "sql" && !has_query(string(src, field)))
            {
                return Err(invalid(format!(
                    "{}：请填写 SQL 或文件路径",
                    string(src, "alias")
                )));
            }
        }
    }
    let schedule = &job["schedule"];
    if schedule["enabled"] == true {
        if schedule["mode"] == "daily-until-success" {
            let (start, end, _) = super::retry_window(schedule)?;
            if start > end {
                return Err(invalid("重试截止时间早于开始时间"));
            }
        } else if !string(schedule, "expression").is_empty() {
            super::validate_cron(string(schedule, "expression"))?;
        } else {
            super::due_slot(schedule, OffsetDateTime::now_utc())?;
        }
    }
    Ok(())
}
fn signature(job: &Value, day: time::Date) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(job).map_err(io_error)?);
    for item in job["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["type"] == "file")
    {
        let mut cfg = item.clone();
        DateVariables::new(day).expand_values(&mut cfg)?;
        let path = string(&cfg, "path").to_lowercase();
        let kind = if path.ends_with(".xls") || path.ends_with(".xlsx") {
            "spreadsheet-source"
        } else {
            "text-source"
        };
        let mut paths = sources::input_files(kind, &cfg).map_err(|mut e| {
            if e.code == "source_file_missing" {
                e = waiting(e.message);
            }
            e.message = format!("{}：{}", string(item, "alias"), e.message);
            e
        })?;
        if cfg["latest"] == true {
            paths.sort_by_key(|p| p.metadata().and_then(|m| m.modified()).ok());
            paths = paths.into_iter().rev().take(1).collect();
        }
        for p in paths {
            hash.update(p.to_string_lossy().as_bytes());
            let meta = p.metadata().map_err(io_error)?;
            hash.update(meta.len().to_le_bytes());
            hash.update(format!("{:?}", meta.modified().map_err(io_error)?).as_bytes());
        }
    }
    Ok(hex::encode(hash.finalize()))
}
fn checked_script(data: Value) -> Result<Value> {
    if data["rows"].as_array().is_some_and(Vec::is_empty) {
        return Err(crate::error::TransportError::validation(
            "development_script_empty", "脚本返回 0 行，数据可能尚未就绪",
        ));
    }
    Ok(data)
}

fn scheduled_run(request: &Value) -> bool {
    request["scheduled"] == true && request["force"] != true && request["manual"] != true
}

fn successful_today(conn: &Connection, job: &Value, now: OffsetDateTime) -> Result<HashSet<String>> {
    let local = super::local_time(now);
    let start = local.date().midnight().assume_offset(local.offset()).unix_timestamp();
    let mut stmt = conn.prepare(
        "SELECT DISTINCT day FROM logs WHERE task=? AND ts>=? AND ts<?
         AND json_extract(body,'$.state')='succeeded' AND json_extract(body,'$.rows')>0"
    ).map_err(io_error)?;
    stmt.query_map(params![string(job,"id"), start, start + 86400], |row| row.get(0))
        .map_err(io_error)?.collect::<rusqlite::Result<_>>().map_err(io_error)
}

fn done_today(conn: &Connection, id: &str, now: OffsetDateTime) -> Result<bool> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM schedule_done WHERE task=? AND today=?)",
        params![id, super::local_time(now).date().to_string()], |r| r.get(0)).map_err(io_error)
}

fn finish_schedule(conn: &Connection, job: &Value, slot: i64, now: OffsetDateTime, results: &[Value]) -> Result<()> {
    if results.iter().any(|r| r["state"] != "succeeded" || r["rows"] == 0) {
        return Ok(());
    }
    // An edit clears the slot while a run is in progress. Don't finish the new schedule.
    conn.execute(
        "INSERT OR REPLACE INTO schedule_done(task,today) SELECT id,? FROM tasks WHERE id=? AND slot=?",
        params![super::local_time(now).date().to_string(), string(job,"id"), slot],
    ).map_err(io_error)?;
    Ok(())
}

fn empty_completed(root: &Path, job: &Value, period: &str, signature: &str) -> Result<bool> {
    // Older clients recorded empty scripts as successful empty periods.
    if job["sources"].as_array().is_some_and(|sources| sources.iter().any(|s| s["type"] == "script")) {
        return Ok(false);
    }
    db(root)?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM empty_periods WHERE task=? AND day=? AND signature=?)",
            params![string(job, "id"), period, signature],
            |row| row.get(0),
        )
        .map_err(io_error)
}

fn record_day(root: &Path, record: &Value) -> Result<()> {
    let mut conn = db(root)?;
    let tx = conn.transaction().map_err(io_error)?;
    let task = string(record, "task");
    let day = string(record, "day");
    tx.execute(
        "INSERT INTO logs VALUES(?,?,?,?,?)",
        params![
            string(record, "id"),
            task,
            day,
            record["at"].as_i64(),
            record.to_string()
        ],
    )
    .map_err(io_error)?;
    if record["state"] == "succeeded" && record["rows"] == 0 {
        tx.execute(
            "INSERT OR REPLACE INTO empty_periods VALUES(?,?,?)",
            params![task, day, string(record, "signature")],
        )
        .map_err(io_error)?;
    } else {
        tx.execute(
            "DELETE FROM empty_periods WHERE task=? AND day=?",
            params![task, day],
        )
        .map_err(io_error)?;
    }
    tx.commit().map_err(io_error)
}

async fn execute(
    state: &AppState,
    manager: &DacpManager,
    root: &Path,
    job: &Value,
    request: &Value,
    progress: Progress<'_>,
) -> Result<Value> {
    validate(job)?;
    let _busy = BUSY
        .try_lock()
        .map_err(|_| monitor::conflict(root))?;
    if let Some(slot) = request["slot"].as_i64().filter(|_| request["scheduled"] == true) {
        if db(root)?.execute("UPDATE tasks SET slot=? WHERE id=? AND COALESCE(slot,-1)<>?",
            params![slot,string(job,"id"),slot]).map_err(io_error)? == 0 {
            return Ok(json!([]));
        }
    }
    let _running = monitor::begin(root,job,request);
    let now = OffsetDateTime::now_utc();
    let days = date_window(job, request, super::local_time(now).date())?;
    if days.len() > 1 && job["mode"] == "replace" {
        return Err(invalid("整表覆盖仅支持单个账期"));
    }
    monitor::stage("", "核对待采集账期");
    report_progress(progress, "", "核对待采集账期");
    let scheduled = scheduled_run(request);
    let completed = if scheduled {
        successful_today(&db(root)?, job, now)?
    } else {
        Default::default()
    };
    let pending: Vec<_> = days.iter().copied().filter(|day| !completed.contains(&day_str(*day, job))).collect();
    let existing = if request["force"] == true || pending.is_empty() {
        json!({})
    } else {
        counts(state, job, &pending).await?
    };
    let mut result = Vec::new();
    let refresh = job["refreshDays"].as_u64().unwrap_or(0) as usize;
    for (i, day) in days.iter().enumerate() {
        if CANCEL.load(std::sync::atomic::Ordering::Relaxed) || root != manager.scope(state).await?
        {
            break;
        }
        let period = day_str(*day, job);
        if completed.contains(&period) { continue; }
        let sig = signature(job, *day);
        if request["force"] != true && job["mode"] == "append"
            && let Ok(key) = &sig
            && db(root)?.query_row(
                "SELECT EXISTS(SELECT 1 FROM logs WHERE task=? AND day=? AND json_extract(body,'$.initialImport')=1 AND json_extract(body,'$.signature')=?)",
                params![string(job,"id"),period,key], |r| r.get::<_,bool>(0),
            ).map_err(io_error)?
        {
            continue;
        }
        if request["force"] != true
            && job["mode"] == "partition"
            && (request["manual"] == true
                || days.len() - i > refresh
                || (request["scheduled"] == true
                    && job["schedule"]["mode"] == "daily-until-success"))
            && let Ok(key) = &sig
            && empty_completed(root, job, &period, key)?
        {
            continue;
        }
        let changed = if request["scheduled"] == true
            && job["sources"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x["type"] == "file"))
        {
            if let Ok(key) = &sig {
                db(root)?.query_row("SELECT COALESCE((SELECT json_extract(body,'$.signature')<>? FROM logs WHERE task=? AND day=? AND json_extract(body,'$.state')='succeeded' ORDER BY ts DESC,rowid DESC LIMIT 1),0)",params![key,string(job,"id"),period],|r|r.get::<_,bool>(0)).map_err(io_error)?
            } else {
                false
            }
        } else {
            false
        };
        if !changed
            && existing[&period].as_u64().unwrap_or(0) > 0
            && (request["manual"] == true || days.len() - i > refresh)
        {
            continue;
        }
        let run = uuid::Uuid::new_v4().to_string();
        let started = std::time::Instant::now();
        let res = match &sig {
            Ok(_) => run_day(state, manager, root, job, *day, &run, progress).await,
            Err(e) => Err(e.clone()),
        };
        let (status, n, error) = match &res {
            Ok(v) => (
                "succeeded",
                v["rowCount"].as_u64().unwrap_or(0),
                String::new(),
            ),
            Err(e) if e.code == "development_waiting" => ("waiting", 0, e.message.clone()),
            Err(e) => ("failed", 0, e.message.clone()),
        };
        let empty_result = res.as_ref().is_err_and(|e| e.code == "development_script_empty");
        let record = json!({"emptyResult":empty_result,"signature":sig.ok(),"id":run,"task":job["id"],"name":job["name"],"table":job["table"],"day":period,"state":status,"rows":n,"error":error,"ms":started.elapsed().as_millis(),"at":OffsetDateTime::now_utc().unix_timestamp()});
        record_day(root, &record)?;
        if let Some(channel) = progress {
            let _ = channel.send(
                json!({"day":period,"state":status,"rows":n,"error":error,"ms":record["ms"]}),
            );
        }
        result.push(record);
        if root != manager.scope(state).await? {
            break;
        }
        let _=collector::api_request_collector(state,"POST","/api/v1/collector/runs/log".into(),Some(json!({"jobId":job["id"],"runId":format!("{run}:{period}:rows={n}"),"state":status,"rowCount":n})),None).await;
        if res.as_ref().is_err_and(|e| e.code == "dacp_auth_required") {
            break;
        }
    }
    if CANCEL.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(invalid("已停止采集，已提交的账期保留"));
    }
    if scheduled && let Some(slot) = request["slot"].as_i64() && root == manager.scope(state).await? {
        finish_schedule(&db(root)?, job, slot, now, &result)?;
    }
    Ok(Value::Array(result))
}
#[tauri::command]
pub async fn development_command(
    window: tauri::Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Value> {
    crate::dacp::require_main(&window)?;
    let action = string(&request, "action");
    if action == "discard_preview" { import::clear(string(&request,"cacheKey")); return Ok(Value::Null); }
    let root = manager.scope(&state).await?;
    allowed(&state, action == "logs").await?;
    let id = string(&request, "id");
    match action {
        "script_dates" => {
            let date = super::parse_date(string(&request, "date"))?;
            Ok(json!(DateVariables::new(date).script_values()))
        }
        "components" => {
            let dir = components_dir(&root);
            components::ensure(&dir, true).await?;
            components::run(&dir, json!({"probe":true})).await
        }
        "logs" => Ok(Value::Array(list(&root, true)?)),
        "list" => Ok(Value::Array(list(&root, false)?)),
        "monitor" => monitor::snapshot(&root, string(&request, "tab")),
        "cancel" => monitor::cancel(&root, string(&request, "runId")),
        "delete" => {
            let _busy = BUSY.try_lock().map_err(|_| invalid("采集执行中"))?;
            db(&root)?
                .execute("DELETE FROM tasks WHERE id=?", [id])
                .map_err(io_error)?;
            Ok(Value::Null)
        }
        "save" => {
            let mut job = request["job"].clone();
            validate(&job)?;
            if string(&job, "id").is_empty() {
                job["id"] = json!(uuid::Uuid::new_v4().to_string());
            }
            let mut conn=db(&root)?;
            let tx=conn.transaction().map_err(io_error)?;
            tx.execute(
                    "INSERT INTO tasks(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,slot=NULL",
                    params![string(&job, "id"), job.to_string()],
                )
                .map_err(io_error)?;
            let receipt=&request["initialImport"];
            if receipt["datasetId"]==job["datasetId"] && receipt["table"]==job["table"]
                && receipt["rows"].as_u64().is_some_and(|n|n>0) {
                let date=super::parse_date(string(receipt,"date"))?;
                let day=day_str(date,&job);
                let id=format!("import:{}",string(receipt,"jobId"));
                let at=OffsetDateTime::now_utc().unix_timestamp();
                let record=json!({"id":id,"task":job["id"],"name":job["name"],"table":job["table"],"day":day,"state":"succeeded","rows":receipt["rows"],"at":at,"error":"","ms":0,"signature":signature(&job,date).ok(),"initialImport":true});
                tx.execute("INSERT OR IGNORE INTO logs VALUES(?,?,?,?,?)",params![id,string(&job,"id"),day,at,record.to_string()]).map_err(io_error)?;
            }
            tx.commit().map_err(io_error)?;
            Ok(job)
        }
        "check" => {
            let date = super::parse_date(string(&request, "date"))?;
            let result = check_sources(
                &state,
                &manager,
                &root,
                &request["job"],
                &DateVariables::new(date),
            )
            .await;
            match result {
                Ok(n) => Ok(json!({"ready":true,"count":n})),
                Err(e) if e.code == "development_waiting" => {
                    Ok(json!({"ready":false,"reason":e.message}))
                }
                Err(e) => Err(e),
            }
        }
        "prepare_import" | "preview" => {
            if request["job"]["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|s| {
                    s["type"] == "dacp" && s["limit"].as_u64().is_some_and(|n| n == 0 || n > 100000)
                })
            {
                return Err(invalid("DACP 行数上限须在 1 到 100000 之间"));
            }
            let date = if string(&request, "date").is_empty() {
                super::local_time(OffsetDateTime::now_utc()).date() - Duration::days(1)
            } else {
                super::parse_date(string(&request, "date"))?
            };
            let importing = action == "prepare_import";
            if importing && let Some(data) = import::cached(&root,&request,date) {
                return import::for_import(data);
            }
            let data = collect(
                &state,
                &manager,
                &root,
                &request["job"],
                date,
                if importing { CollectMode::Import } else if request["listagg"] == true { CollectMode::Listagg } else { CollectMode::Preview },
                None,
            )
            .await?;
            if manager.scope(&state).await? != root {return Err(invalid("登录用户已变更"));}
            if importing { import::for_import(data) } else { Ok(import::preview(&root,&request,date,data)) }
        }
        "run" | "counts" => {
            let job = list(&root, false)?
                .into_iter()
                .find(|v| v["id"] == id)
                .ok_or_else(|| invalid("任务不存在"))?;
            if action == "counts" {
                return counts(
                    &state,
                    &job,
                    &date_window(
                        &job,
                        &request,
                        super::local_time(OffsetDateTime::now_utc()).date(),
                    )?,
                )
                .await;
            }
            let progress = progress.map(|id| id.channel_on(window));
            let mut request = request;
            request["scheduled"] = json!(false);
            execute(&state, &manager, &root, &job, &request, progress.as_ref()).await
        }
        _ => Err(invalid("不支持的采集操作")),
    }
}
pub(crate) async fn tick(state: &AppState, manager: &DacpManager) {
    let Ok(root) = manager.scope(state).await else {
        return;
    };
    if !root.join("development.sqlite").exists() {
        return;
    }
    let Ok(jobs) = list(&root, false) else { return };
    for job in jobs {
        let now = OffsetDateTime::now_utc();
        let Ok(Some(slot)) = super::due_slot(&job["schedule"], now) else {
            continue;
        };
        let id = string(&job, "id");
        if !db(&root).is_ok_and(|db| {
            if done_today(&db, id, now).unwrap_or(false) { return false; }
            db.query_row(
                "SELECT COALESCE(slot,-1)<>? FROM tasks WHERE id=?",
                params![slot, id],
                |r| r.get::<_, bool>(0),
            )
            .unwrap_or(false)
        }) {
            continue;
        }
        if BUSY.try_lock().is_err() || allowed(state, false).await.is_err() {
            return;
        }
        if let Err(e) = execute(
            state,
            manager,
            &root,
            &job,
            &json!({"scheduled":true,"slot":slot}),
            None,
        )
        .await
        {
            eprintln!("development: {}", e.message)
        }
    }
}

#[cfg(test)]
#[path = "development_test.rs"]
mod tests;
