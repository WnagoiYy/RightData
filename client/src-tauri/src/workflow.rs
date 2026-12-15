//! Local-first workflow execution. Public core functions are shared with desktop/MCP callers.
use crate::{
    agent, collector,
    dacp::DacpManager,
    error::{Result, TransportError},
    storage::Storage,
    transport::AppState,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::OnceLock,
};
use time::{Duration, OffsetDateTime, UtcOffset};
use tokio::io::AsyncWriteExt;

#[path = "workflow_agent_test.rs"]
mod agent_test;
#[path = "workflow_dates.rs"]
pub(crate) mod dates;
use dates::DateVariables;
#[path = "workflow_sources.rs"]
mod sources;
#[path="development.rs"]
pub(crate) mod development;
pub(crate) use agent_test::AgentWorkflowTest;

static EXECUTION_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
const WORKER: &str = include_str!("workflow_worker.py");

fn invalid(message: impl Into<String>) -> TransportError {
    TransportError::validation("workflow_invalid", message)
}
fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
fn kind(node: &Value) -> &str {
    node.pointer("/data/kind")
        .and_then(Value::as_str)
        .unwrap_or("")
}
fn local_time(now: OffsetDateTime) -> OffsetDateTime {
    now.to_offset(UtcOffset::from_hms(8, 0, 0).unwrap())
}
fn iso_date(date: time::Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        date.month() as u8,
        date.day()
    )
}
fn parse_date(value: &str) -> Result<time::Date> {
    let value = value.replace('-', "");
    if value.len() != 8 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid("账期须为 YYYY-MM-DD 或 YYYYMMDD"));
    }
    time::Date::from_calendar_date(
        value[..4].parse().unwrap(),
        time::Month::try_from(value[4..6].parse::<u8>().unwrap())
            .map_err(|_| invalid("月份无效"))?,
        value[6..].parse().unwrap(),
    )
    .map_err(|_| invalid("账期无效"))
}

fn check_target_fields(schema: &Value, keys: &[String], rows: &[Value], mode: &str) -> Result<()> {
    let fields = schema["fields"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("目标表没有可写入字段"))?;
    let missing = keys
        .iter()
        .filter(|name| {
            !fields
                .iter()
                .any(|f| string(f, "name").eq_ignore_ascii_case(name))
        })
        .map(String::as_str)
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(invalid(format!("目标表缺少字段：{}", missing.join("、"))));
    }
    if mode == "upsert"
        && !fields
            .iter()
            .any(|f| f["primaryKey"] == true || f["unique"] == true)
    {
        return Err(invalid("更新写入需要目标表有主键或唯一约束"));
    }
    for field in fields.iter().filter(|f| f["nullable"] == false) {
        let name = string(field, "name");
        if let Some(key) = keys.iter().find(|key| key.eq_ignore_ascii_case(name)) {
            if let Some(index) = rows.iter().position(|row| row[key].is_null()) {
                return Err(invalid(format!("第 {} 行的「{name}」不能为空", index + 1)));
            }
        } else if field["default"].is_null() {
            return Err(invalid(format!("上游缺少目标表必填字段：{name}")));
        }
    }
    Ok(())
}

#[path = "workflow_store.rs"]
mod store;
#[cfg(test)]
use std::{
    fs::{self, OpenOptions},
    io::Write,
};
use store::{Store, change};
#[cfg(test)]
use store::{read_store, write_store};

async fn root(state: &AppState, manager: &DacpManager) -> Result<PathBuf> {
    Ok(manager.scope(state).await?.join("workflows"))
}

#[path = "workflow_plan.rs"]
mod graph;
use graph::{Dependencies, plan};

fn validate_job(job: &Value) -> Result<Vec<Value>> {
    if string(job, "name").trim().is_empty() {
        return Err(invalid("请填写流程名称"));
    }
    let flow = job.get("flow").ok_or_else(|| invalid("缺少流程定义"))?;
    let nodes = plan(flow)?;
    for node in &nodes {
        if kind(node) == "report-analysis" {
            agent::validate_report_workflow(&node["data"]["config"])?;
        }
        let config = &node["data"]["config"];
        if kind(node) == "write"
            && config["mode"] == "period-replace"
            && (string(config, "table").trim().is_empty()
                || string(config, "periodField").trim().is_empty()
                || string(config, "datasetId").trim().is_empty()
                    && string(config, "datasetName").trim().is_empty())
        {
            return Err(invalid("按账期覆盖须配置目标数据库、表和账期字段"));
        }
    }
    if collector::reject_sensitive(flow) {
        return Err(invalid("流程定义不能保存凭据，请使用系统环境变量"));
    }
    if let Some(s) = flow
        .get("schedule")
        .filter(|s| s.get("enabled") == Some(&json!(true)))
    {
        if string(s, "mode") == "daily-until-success" {
            let start = minute_of_day(string(s, "startAt"))?;
            let end = minute_of_day(string(s, "endAt"))?;
            if end < start
                || s.get("intervalMinutes")
                    .and_then(Value::as_i64)
                    .is_none_or(|n| n < 1 || n > 1440)
            {
                return Err(invalid("重试时段或间隔无效"));
            }
        } else if let Some(expression) = s.get("expression").and_then(Value::as_str) {
            validate_cron(expression)?;
        }
    }
    Ok(nodes)
}
fn minute_of_day(value: &str) -> Result<i64> {
    let parts: Vec<_> = value.split(':').collect();
    if parts.len() != 2 {
        return Err(invalid("时间须为 HH:mm"));
    }
    let h = parts[0].parse::<i64>().map_err(|_| invalid("小时无效"))?;
    let m = parts[1].parse::<i64>().map_err(|_| invalid("分钟无效"))?;
    if !(0..24).contains(&h) || !(0..60).contains(&m) {
        return Err(invalid("时间无效"));
    }
    Ok(h * 60 + m)
}
fn validate_cron(expression: &str) -> Result<()> {
    let fields: Vec<_> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(invalid("Cron 须为分、时、日、月、周五段"));
    }
    for (field, (min, max)) in fields
        .iter()
        .zip([(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)])
    {
        for part in field.split(',') {
            if part == "*" {
                continue;
            }
            if let Some(step) = part.strip_prefix("*/") {
                if step
                    .parse::<i32>()
                    .is_ok_and(|v| v > 0 && v <= max - min + 1)
                {
                    continue;
                }
                return Err(invalid("Cron 步长无效"));
            }
            let values: Vec<_> = part.split('-').collect();
            let parsed: Vec<_> = values
                .iter()
                .filter_map(|n| n.parse::<i32>().ok())
                .collect();
            if values.len() > 2
                || parsed.len() != values.len()
                || parsed.iter().any(|n| *n < min || *n > max)
                || (parsed.len() == 2 && parsed[0] > parsed[1])
            {
                return Err(invalid("Cron 范围无效"));
            }
        }
    }
    Ok(())
}

pub(crate) async fn list(state: &AppState, manager: &DacpManager, scope: &str) -> Result<Value> {
    if scope == "cloud" {
        let mut value = collector::api_request_collector(
            state,
            "GET",
            "/api/v1/collector/jobs".into(),
            None,
            None,
        )
        .await?;
        if let Some(items) = value.get_mut("items").and_then(Value::as_array_mut) {
            for item in items {
                item["scope"] = json!("cloud");
            }
        }
        return Ok(value);
    }
    let root = root(state, manager).await?;
    let now = OffsetDateTime::now_utc();
    store::read(&root, |store| {
        let mut jobs = store.jobs.clone();
        for job in &mut jobs {
            match plan(&job["flow"]) {
                Err(error) => {
                    job["configurationError"] = json!(error.message);
                    job["nextRunAt"] = Value::Null;
                }
                Ok(nodes) => {
                    job["nextRunAt"] = json!(next_slot(
                        job,
                        &store.runs,
                        now,
                        report_analysis_only(&nodes)
                    ));
                }
            }
        }
        let mut result = json!({});
        result["items"] = Value::Array(jobs);
        result
    })
}

pub(crate) async fn save(state: &AppState, manager: &DacpManager, mut job: Value) -> Result<Value> {
    let nodes = validate_job(&job)?;
    if nodes.iter().any(|node| kind(node) == "report-analysis") {
        agent::authorize_report_workflow(state).await?;
    }
    let root = root(state, manager).await?;
    let id = if string(&job, "id").is_empty() {
        uuid::Uuid::new_v4().to_string()
    } else {
        string(&job, "id").to_owned()
    };
    if let Some(fields) = job.as_object_mut() {
        fields.remove("configurationError");
        fields.remove("nextRunAt");
    }
    job["id"] = json!(id);
    job["scope"] = json!("local");
    job["updatedAt"] = json!(OffsetDateTime::now_utc().unix_timestamp());
    job["flow"]["uploadPolicy"] = json!("manual");
    change(&root, |store, delta| {
        if let Some(existing) = store.jobs.iter().find(|j| string(j, "id") == id) {
            job["createdAt"] = existing["createdAt"].clone();
            job["status"] = existing["status"].clone();
        } else {
            job["createdAt"] = job["updatedAt"].clone();
            job["status"] = json!("idle");
        }
        delta.job(job.clone());
        Ok(job)
    })
}
pub(crate) async fn delete(state: &AppState, manager: &DacpManager, id: &str) -> Result<Value> {
    let root = root(state, manager).await?;
    change(&root, |_, delta| {
        delta.delete_job(id);
        Ok(json!({"deleted":true}))
    })
}
pub(crate) async fn logs(state: &AppState, manager: &DacpManager, id: &str) -> Result<Value> {
    log_page(state, manager, &json!({"jobId":id})).await
}

pub(crate) async fn log_page(
    state: &AppState,
    manager: &DacpManager,
    query: &Value,
) -> Result<Value> {
    let root = root(state, manager).await?;
    store::read(&root, |store| filter_logs(&store.runs, query))
}

fn filter_logs(runs: &[Value], query: &Value) -> Value {
    let id = string(query, "jobId");
    let status = string(query, "state");
    let text = string(query, "query").trim();
    let size = query["pageSize"].as_u64().map(|n| n.clamp(1, 200) as usize);
    let offset = (query["page"].as_u64().unwrap_or(1).saturating_sub(1) as usize)
        .saturating_mul(size.unwrap_or_default());
    let mut total = 0;
    let mut items = Vec::new();
    for run in runs.iter().rev() {
        if !id.is_empty() && string(run, "jobId") != id
            || !status.is_empty() && string(run, "state") != status
            || !text.is_empty()
                && !format!("{} {}", string(run, "name"), string(run, "taskdate")).contains(text)
        {
            continue;
        }
        if total >= offset && size.is_none_or(|limit| items.len() < limit) {
            items.push(run.clone());
        }
        total += 1;
    }
    let mut result = json!({"total":total});
    result["items"] = Value::Array(items);
    result
}

pub(crate) async fn pause(state: &AppState, manager: &DacpManager, id: &str) -> Result<Value> {
    let root = root(state, manager).await?;
    change(&root, |store, delta| {
        let mut job = store
            .jobs
            .iter()
            .find(|j| string(j, "id") == id)
            .cloned()
            .ok_or_else(|| invalid("本机流程不存在"))?;
        job["enabled"] = json!(false);
        delta.job(job);
        Ok(json!({"paused":true}))
    })
}
pub(crate) async fn transfer(
    state: &AppState,
    manager: &DacpManager,
    request: Value,
) -> Result<Value> {
    let action = string(&request, "action");
    let id = string(&request, "id");
    if action == "import" {
        let parsed: Value = serde_json::from_str(string(&request, "text"))
            .map_err(|_| invalid("粘贴内容不是有效 JSON"))?;
        if parsed.get("format").is_some()
            && (string(&parsed, "format") != "rightdata-workflow"
                || parsed.get("version") != Some(&json!(1)))
        {
            return Err(invalid("不支持的流程导出格式"));
        }
        let mut job = parsed.get("job").unwrap_or(&parsed).clone();
        job["id"] = Value::Null;
        job["enabled"] = json!(false);
        return save(state, manager, job).await;
    }
    let cloud = action == "download";
    let list = list(state, manager, if cloud { "cloud" } else { "local" }).await?;
    let mut job = list["items"]
        .as_array()
        .and_then(|items| items.iter().find(|j| string(j, "id") == id))
        .cloned()
        .ok_or_else(|| invalid("流程不存在"))?;
    match action {
        "export"=> {let portable=json!({"name":job["name"],"source":job["source"],"table":job["table"],"enabled":false,"flow":job["flow"]});Ok(json!({"text":serde_json::to_string_pretty(&json!({"format":"rightdata-workflow","version":1,"job":portable})).unwrap()}))},
        "download"=>{job["cloudId"]=job["id"].clone();job["id"]=Value::Null;job["enabled"]=json!(false);save(state,manager,job).await},
        "sync"=>collector::api_request_collector(state,"PUT",format!("/api/v1/collector/jobs/{id}"),Some(json!({"id":id,"name":job["name"],"source":job["source"].as_str().unwrap_or(""),"table":job["table"].as_str().unwrap_or(""),"enabled":false,"flow":job["flow"]})),Some(uuid::Uuid::new_v4().to_string())).await,
        _=>Err(invalid("未知流程操作"))
    }
}

fn lookup<'a>(reference: &str, outputs: &'a BTreeMap<String, Value>) -> Result<&'a Value> {
    let mut parts = reference.split('.');
    let id = parts.next().unwrap_or("");
    let mut value = outputs
        .get(id)
        .ok_or_else(|| invalid(format!("上游节点尚无输出：{id}")))?;
    for part in parts {
        value = if let Some(array) = value.as_array() {
            part.parse::<usize>().ok().and_then(|i| array.get(i))
        } else {
            value.get(part)
        }
        .ok_or_else(|| invalid(format!("变量不存在：{reference}")))?;
    }
    Ok(value)
}
#[cfg(test)]
fn resolve(value: &Value, outputs: &BTreeMap<String, Value>, date: &str) -> Result<Value> {
    resolve_config(value, outputs, &DateVariables::new(parse_date(date)?), "")
}

fn resolve_config(
    value: &Value,
    outputs: &BTreeMap<String, Value>,
    dates: &DateVariables,
    field: &str,
) -> Result<Value> {
    match value {
        Value::String(raw) => {
            let text = if field == "sql" {
                dates.sql(raw)?
            } else {
                dates.expand(raw, false)?
            };
            if let Some(reference) = text.strip_prefix("{{").and_then(|s| s.strip_suffix("}}")) {
                if !reference.contains("{{") {
                    return lookup(reference.trim(), outputs).cloned();
                }
            }
            let mut result = String::with_capacity(text.len());
            let mut rest = text.as_str();
            while let Some((literal, token)) = rest.split_once("{{") {
                let (reference, tail) = token
                    .split_once("}}")
                    .ok_or_else(|| invalid("变量引用缺少 }}"))?;
                let item = lookup(reference.trim(), outputs)?;
                result.push_str(literal);
                match item {
                    Value::Array(_) | Value::Object(_) => {
                        return Err(invalid("数组或对象必须作为完整变量传入"));
                    }
                    Value::String(value) => result.push_str(value),
                    _ => result.push_str(&item.to_string()),
                }
                rest = tail;
            }
            result.push_str(rest);
            Ok(Value::String(result))
        }
        Value::Array(items) => items
            .iter()
            .map(|item| resolve_config(item, outputs, dates, ""))
            .collect::<Result<Vec<_>>>()
            .map(Value::Array),
        Value::Object(items) => items
            .iter()
            .map(|(k, v)| Ok((k.clone(), resolve_config(v, outputs, dates, k)?)))
            .collect::<Result<serde_json::Map<String, Value>>>()
            .map(Value::Object),
        _ => Ok(value.clone()),
    }
}

async fn worker(
    runtime: &str,
    kind: &str,
    config: Value,
    environment: &BTreeMap<String, String>,
) -> Result<Value> {
    let mut command = tokio::process::Command::new(runtime);
    command
        .args(["-c", WORKER])
        .envs(environment)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .kill_on_drop(true)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| invalid(format!("无法启动 Python：{e}")))?;
    let mut request = json!({"kind":kind});
    request["config"] = config;
    let input = serde_json::to_vec(&request).map_err(|e| invalid(e.to_string()))?;
    drop(request);
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| invalid("Python 输入不可用"))?;
    let write = async move {
        stdin.write_all(&input).await?;
        stdin.shutdown().await
    };
    let work = async {
        let (written, output) = tokio::join!(write, child.wait_with_output());
        written.map_err(|e| invalid(e.to_string()))?;
        output.map_err(|e| invalid(e.to_string()))
    };
    let output = tokio::time::timeout(std::time::Duration::from_secs(1900), work)
        .await
        .map_err(|_| invalid("节点执行超时"))??;
    let mut result: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| invalid("Python 节点没有返回有效结果"))?;
    if !output.status.success() || result["ok"] != true {
        return Err(invalid(string(&result, "error")));
    }
    Ok(result["value"].take())
}

fn due_slot(schedule: &Value, now: OffsetDateTime) -> Result<Option<i64>> {
    if schedule.get("enabled") != Some(&json!(true)) {
        return Ok(None);
    }
    let local = local_time(now);
    if string(schedule, "mode") == "daily-until-success" {
        let (start, end, step) = retry_window(schedule)?;
        let minute = local.hour() as i64 * 60 + local.minute() as i64;
        if minute < start || minute > end {
            return Ok(None);
        }
        let slot = start + (minute - start) / step * step;
        return Ok(Some(
            local
                .date()
                .midnight()
                .assume_offset(local.offset())
                .unix_timestamp()
                + slot * 60,
        ));
    }
    if !string(schedule, "expression").is_empty() {
        return Ok(
            collector::cron_matches(string(schedule, "expression"), local)
                .then_some(now.unix_timestamp() / 60 * 60),
        );
    }
    if !string(schedule, "dailyAt").is_empty() {
        let minute = minute_of_day(string(schedule, "dailyAt"))?;
        return Ok(
            (local.hour() as i64 * 60 + local.minute() as i64 >= minute).then_some(
                local
                    .date()
                    .midnight()
                    .assume_offset(local.offset())
                    .unix_timestamp()
                    + minute * 60,
            ),
        );
    }
    let seconds = schedule_interval(schedule);
    Ok(Some(now.unix_timestamp().div_euclid(seconds) * seconds))
}

fn retry_window(schedule: &Value) -> Result<(i64, i64, i64)> {
    let start = minute_of_day(string(schedule, "startAt"))?;
    let end = minute_of_day(string(schedule, "endAt"))?;
    let step = schedule["intervalMinutes"]
        .as_i64()
        .filter(|n| (1..=1440).contains(n))
        .ok_or_else(|| invalid("重试间隔无效"))?;
    Ok((start, end, step))
}

fn schedule_interval(schedule: &Value) -> i64 {
    schedule
        .get("intervalSeconds")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .unwrap_or(3600)
}

#[cfg(test)]
fn next_run_at(job: &Value, runs: &[Value], now: OffsetDateTime) -> Option<i64> {
    next_slot(
        job,
        runs,
        now,
        report_analysis_only(&plan(&job["flow"]).ok()?),
    )
}

fn next_slot(job: &Value, runs: &[Value], now: OffsetDateTime, analysis_only: bool) -> Option<i64> {
    let flow = &job["flow"];
    let schedule = &flow["schedule"];
    if job["enabled"] != true || schedule["enabled"] != true {
        return None;
    }
    let mode = string(schedule, "mode");
    let id = string(job, "id");
    let runs: Vec<_> = runs
        .iter()
        .filter(|run| string(run, "jobId") == id)
        .collect();
    let attempted: HashSet<_> = runs.iter().filter_map(|run| run["slot"].as_i64()).collect();
    let skip_successes = mode == "daily-until-success" || !analysis_only;
    let successful: HashSet<_> = runs
        .iter()
        .filter(|run| string(run, "state") == "succeeded")
        .map(|run| string(run, "taskdate"))
        .collect();

    let expression = string(schedule, "expression");
    let daily_at = string(schedule, "dailyAt");
    let interval = schedule_interval(schedule);
    let mut cron_calendar = None;
    let mut offsets = Vec::new();
    if mode == "daily-until-success" {
        let (start, end, step) = retry_window(schedule).ok()?;
        offsets.extend(
            (start..=end)
                .step_by(step as usize)
                .map(|minute| minute * 60),
        );
    } else if !expression.is_empty() {
        validate_cron(expression).ok()?;
        let fields: Vec<_> = expression.split_whitespace().collect();
        cron_calendar = Some((fields[2], fields[3], fields[4]));
        let minutes: Vec<_> = (0..60)
            .filter(|minute| collector::cron_field_matches(fields[0], *minute, 0, 59))
            .collect();
        for hour in (0..24).filter(|hour| collector::cron_field_matches(fields[1], *hour, 0, 23)) {
            offsets.extend(
                minutes
                    .iter()
                    .map(|minute| i64::from(hour) * 3600 + i64::from(*minute) * 60),
            );
        }
    } else if !daily_at.is_empty() {
        offsets.push(minute_of_day(daily_at).ok()? * 60);
    }
    let fixed_interval =
        mode != "daily-until-success" && expression.is_empty() && daily_at.is_empty();
    let local = local_time(now);
    let earliest = due_slot(schedule, now)
        .ok()
        .flatten()
        .unwrap_or(now.unix_timestamp());
    // Include the longest leap-day gap across a non-leap century.
    for day in 0..=8 * 366 {
        let date = local.date().checked_add(Duration::days(day))?;
        if skip_successes && successful.contains(iso_date(scheduled_date(schedule, date)?).as_str())
        {
            continue;
        }
        if let Some((dom, month, weekday)) = cron_calendar
            && !collector::cron_calendar_matches(dom, month, weekday, date)
        {
            continue;
        }
        let midnight = date
            .midnight()
            .assume_offset(local.offset())
            .unix_timestamp();
        let lower_bound = earliest.max(midnight);
        if fixed_interval {
            let first = lower_bound
                .checked_add((interval - lower_bound.rem_euclid(interval)) % interval)?;
            if let Some(slot) = (first..midnight + 86400)
                .step_by(interval as usize)
                .find(|slot| !attempted.contains(slot))
            {
                return Some(slot);
            }
        } else if let Some(slot) = offsets
            .iter()
            .map(|offset| midnight + offset)
            .find(|slot| *slot >= lower_bound && !attempted.contains(slot))
        {
            return Some(slot);
        }
    }
    None
}

pub(crate) async fn configured_runtime(state: &AppState, manager: &DacpManager) -> Result<String> {
    let storage = Storage::new(manager.scope(state).await?)?;
    let value = storage
        .load_app_secret("python-settings.enc", b"rightdata/python-settings/v1")?
        .map(|v| serde_json::from_str::<Value>(&v))
        .transpose()
        .map_err(|_| invalid("Python 环境配置损坏"))?
        .unwrap_or(Value::Null);
    Ok(value
        .get("defaultPath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("python")
        .to_owned())
}

// JSON requests have a 2 MiB envelope and a 10,000-row server limit.
// Count escaped UTF-8 bytes without materializing a copy of the dataset.
fn upload_chunks(rows: &[Value]) -> Result<Vec<usize>> {
    const MAX_JSON: u64 = 2 * 1024 * 1024 - 128;
    const MAX_ROWS: usize = 10_000;
    if rows.len() > 100_000 {
        return Err(invalid("单次写入系统数据库最多 100000 行，请缩小查询范围"));
    }
    let mut sizes = Vec::new();
    let (mut count, mut bytes) = (0, 0);
    for (index, row) in rows.iter().enumerate() {
        let size = {
            struct Counter(u64);
            impl std::io::Write for Counter {
                fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                    self.0 += buf.len() as u64;
                    Ok(buf.len())
                }
                fn flush(&mut self) -> std::io::Result<()> {
                    Ok(())
                }
            }
            let mut counter = Counter(0);
            serde_json::to_writer(&mut counter, row).map_err(|e| invalid(e.to_string()))?;
            counter.0 + 1
        };
        if size > MAX_JSON {
            return Err(invalid(format!("第 {} 行超过单次上传大小限制", index + 1)));
        }
        if count == MAX_ROWS || bytes + size > MAX_JSON {
            sizes.push(count);
            count = 0;
            bytes = 0;
        }
        count += 1;
        bytes += size;
    }
    if count > 0 {
        sizes.push(count);
    }
    Ok(sizes)
}

async fn write_dataset(
    state: &AppState,
    config: &Value,
    rows: Value,
    identity: &str,
    date: &str,
    preview: bool,
) -> Result<Value> {
    use sha2::{Digest, Sha256};
    let mut config = config.clone();
    let period_replace = config["mode"] == "period-replace";
    if string(&config, "datasetId").is_empty() {
        let name = string(&config, "datasetName");
        if period_replace {
            let connections = collector::api_request_collector(
                state,
                "GET",
                "/api/v1/data-connections".into(),
                None,
                None,
            )
            .await?;
            let mut matches = connections["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| string(item, "name") == name);
            if let Some(connection) = matches.next() {
                if matches.next().is_some() || string(connection, "datasetId").is_empty() {
                    return Err(invalid(format!("目标连接重名或未绑定数据库：{name}")));
                }
                config["datasetId"] = connection["datasetId"].clone();
            }
        }
    }
    if string(&config, "datasetId").is_empty() {
        let name = string(&config, "datasetName");
        let result =
            collector::api_request_collector(state, "GET", "/api/v1/datasets".into(), None, None)
                .await?;
        let matches: Vec<_> = result["datasets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| string(item, "name") == name)
            .collect();
        if matches.len() != 1 {
            return Err(invalid(format!("业务数据库名称不存在或重名：{name}")));
        }
        config["datasetId"] = matches[0]["id"].clone();
    }
    let mut records = rows;
    let rows = records
        .as_array()
        .filter(|r| !r.is_empty())
        .ok_or_else(|| invalid("入库节点没有数据"))?;
    let count = rows.len();
    let keys = rows[0]
        .as_object()
        .ok_or_else(|| invalid("入库行必须为对象"))?
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    if rows.iter().any(|r| {
        r.as_object()
            .is_none_or(|o| o.len() != keys.len() || keys.iter().any(|k| !o.contains_key(k)))
    }) {
        return Err(invalid("入库行字段不一致"));
    }
    let batches = if period_replace {
        Vec::new()
    } else {
        upload_chunks(rows)?
    };
    if preview {
        if period_replace {
            validate_period(&config, rows, date)?;
        }
        let path = sources::table_path(&config)?;
        let schema =
            collector::api_request_collector(state, "GET", format!("{path}/schema"), None, None)
                .await
                .map_err(|error| {
                    invalid(format!(
                        "无法读取目标表「{}」：{}",
                        string(&config, "table"),
                        error.message
                    ))
                })?;
        check_target_fields(&schema, &keys, rows, string(&config, "mode"))?;
        return Ok(json!({"rowCount":rows.len()}));
    }
    let target_identity = format!(
        "{identity}:{}:{}",
        string(&config, "datasetId"),
        string(&config, "table")
    );
    let batch_key = format!(
        "workflow-{}",
        hex::encode(Sha256::digest(target_identity.as_bytes()))
    );
    if period_replace {
        let operations = period_operations(&config, rows, date)?;
        let result = collector::api_request_collector(
            state,
            "POST",
            format!("{}/records:mutate", sources::table_path(&config)?),
            Some(json!({"operations":operations})),
            Some(batch_key.clone()),
        )
        .await?;
        if result["inserted"].as_u64() != Some(rows.len() as u64) {
            return Err(invalid("业务库提交行数与本次账期数据不一致"));
        }
        return Ok(
            json!({"rowCount":result["inserted"],"deletedRows":result["deleted"],
            "commitKey":batch_key,"alreadyCommitted":result["replayed"]}),
        );
    }
    let schema: Vec<_> = keys
        .iter()
        .map(|key| json!({"name":key,"dataType":"VARCHAR","nullable":true}))
        .collect();
    let mode = if string(&config, "mode").is_empty() {
        "append"
    } else {
        string(&config, "mode")
    };
    let start = json!({"datasetId":config["datasetId"],"table":config["table"],"mode":mode,
        "schema":schema,"periodField":config["periodField"],"period":config["period"],"taskId":identity,"runId":batch_key});
    let batch = collector::api_request_collector(
        state,
        "POST",
        "/api/v1/collections/uploads".into(),
        Some(start),
        Some(batch_key.clone()),
    )
    .await?;
    let batch_id = string(&batch, "id");
    if batch_id.is_empty() {
        return Err(invalid("业务库没有返回批次凭据"));
    }
    if string(&batch, "state") == "committed" {
        if batch["rowCount"].as_u64() != Some(count as u64) {
            return Err(invalid(
                "该账期已提交的行数与本次输入不一致，请核对流程日志",
            ));
        }
        return Ok(
            json!({"rowCount":batch["rowCount"],"uploadId":batch_id,"commitKey":batch_key,"alreadyCommitted":true}),
        );
    }
    if string(&batch, "state") != "open" {
        return Err(invalid("业务库批次不可提交"));
    }
    let Value::Array(rows) = records.take() else {
        unreachable!()
    };
    let mut records = rows.into_iter();
    let mut offset = 0;
    for size in batches {
        let mut body = json!({"offset":offset});
        body["rows"] = Value::Array(records.by_ref().take(size).collect());
        let ack = collector::api_request_collector(
            state,
            "POST",
            format!("/api/v1/collections/uploads/{batch_id}/chunks"),
            Some(body),
            Some(format!("{batch_key}-{offset}")),
        )
        .await?;
        offset += size;
        if ack["rowCount"]
            .as_u64()
            .is_none_or(|n| n < offset as u64 || n > count as u64)
        {
            return Err(invalid("系统数据库接收的分批行数与本次输入不一致"));
        }
    }
    let committed = collector::api_request_collector(
        state,
        "POST",
        format!("/api/v1/collections/uploads/{batch_id}/commit"),
        Some(json!({"expectedRows":count})),
        Some(format!("{batch_key}-commit")),
    )
    .await?;
    if string(&committed, "state") != "committed" {
        return Err(invalid("业务库尚未确认提交"));
    }
    if committed["rowCount"].as_u64() != Some(count as u64) {
        return Err(invalid(
            "业务库提交行数与本次数据不一致，请核对流程日志中的批次",
        ));
    }
    Ok(
        json!({"rowCount":committed["rowCount"],"uploadId":batch_id,"commitKey":batch_key,"alreadyCommitted":false}),
    )
}

fn merge_rows(mut upstream: Value) -> Result<Value> {
    let inputs = upstream
        .get_mut("inputs")
        .and_then(Value::as_array_mut)
        .filter(|inputs| inputs.len() >= 2)
        .ok_or_else(|| invalid("合并数据至少需要两个上游节点"))?;
    let mut merged = Vec::new();
    let mut fields: Option<Vec<String>> = None;
    for input in inputs {
        if fields.is_none()
            && let Some(names) = input["columns"].as_array().filter(|v| !v.is_empty())
        {
            let names = names.iter().map(Value::as_str).collect::<Option<Vec<_>>>();
            if let Some(names) = names {
                if names.iter().collect::<HashSet<_>>().len() != names.len() {
                    return Err(invalid("合并数据的表头重复"));
                }
                fields = Some(names.into_iter().map(str::to_owned).collect());
            }
        }
        let rows = input
            .get_mut("rows")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| invalid("合并数据的上游必须输出数据行"))?;
        for row in rows.iter() {
            let object = row
                .as_object()
                .ok_or_else(|| invalid("合并的数据行必须为对象"))?;
            let names = fields.get_or_insert_with(|| object.keys().cloned().collect::<Vec<_>>());
            if names.len() != object.len() || names.iter().any(|name| !object.contains_key(name)) {
                return Err(invalid("待合并的数据行字段不一致"));
            }
        }
        if merged.is_empty() {
            merged = std::mem::take(rows);
        } else {
            merged.append(rows);
        }
    }
    let mut result = json!({"rowCount":merged.len(),"columns":fields.unwrap_or_default()});
    result["rows"] = Value::Array(merged);
    Ok(result)
}

fn validate_period<'a>(config: &'a Value, rows: &[Value], date: &str) -> Result<(&'a str, String)> {
    let field = string(config, "periodField").trim();
    if field.is_empty() || rows.is_empty() || rows.len() > 999 {
        return Err(invalid(
            "按账期覆盖要求指定账期字段，且一次入库 1 至 999 行",
        ));
    }
    let period = match string(config, "periodFormat") {
        "" | "compact" => date.replace('-', ""),
        "iso" => date.to_owned(),
        _ => return Err(invalid("账期格式须为 YYYYMMDD 或 YYYY-MM-DD")),
    };
    if rows.iter().any(|row| {
        !row.get(field).is_some_and(|value| {
            value.as_str() == Some(period.as_str())
                || value.is_number() && value.to_string() == period
        })
    }) {
        return Err(invalid(format!(
            "写入数据的「{field}」必须全部等于本次账期 {period}"
        )));
    }
    if let Some(check) = config.get("rollupCheck") {
        agent_test::verify_rollup(check, rows)?;
    }
    Ok((field, period))
}

fn period_operations(config: &Value, rows: &[Value], date: &str) -> Result<Vec<Value>> {
    let (field, period) = validate_period(config, rows, date)?;
    let mut operations =
        vec![json!({"action":"delete","filter":{"field":field,"op":"eq","value":period}})];
    operations.extend(
        rows.iter()
            .map(|row| json!({"action":"insert","values":row})),
    );
    Ok(operations)
}

// Keep references to the sole direct input out of the serialized batch. All
// other expressions, including a nested field, are resolved in the normal way.
fn prepare_python_inputs(
    config: &mut Value,
    parents: &[&str],
    outputs: &BTreeMap<String, Value>,
) -> Vec<usize> {
    let mut rows = Vec::new();
    let binding = match parents {
        [id] if outputs.get(*id).is_some_and(|v| v["rows"].is_array()) => {
            Some(format!("{id}.rows"))
        }
        _ => None,
    };
    if let Some(inputs) = config.get_mut("inputs").and_then(Value::as_array_mut) {
        for (i, input) in inputs.iter_mut().enumerate() {
            let Some(text) = input.get("source").and_then(Value::as_str) else {
                continue;
            };
            let name = text
                .strip_prefix("{{")
                .and_then(|s| s.strip_suffix("}}"))
                .map(str::trim);
            if binding.is_some() && name == binding.as_deref() {
                rows.push(i);
                input["source"] = Value::Null;
            } else if let Ok(literal) = serde_json::from_str::<Value>(text) {
                input["source"] = literal;
            }
        }
    }
    rows
}

async fn execute_node(
    state: &AppState,
    manager: &DacpManager,
    node: &Value,
    mut config: Value,
    mut upstream: Value,
    runtime: &str,
    environment: &BTreeMap<String, String>,
    identity: &str,
    date: &str,
    preview: bool,
) -> Result<Value> {
    match kind(node) {
        "start" => Ok(upstream),
        "end" => Ok(upstream),
        "source" => collector::run_dacp_sql(manager, state, config).await,
        "python" => {
            let mut inputs = serde_json::Map::new();
            let mut row_arguments = Vec::new();
            let row_indices = config
                .get_mut("_rowIndices")
                .map(Value::take)
                .unwrap_or_default();
            match config.get_mut("inputs").map(Value::take) {
                Some(Value::Array(items)) => {
                    for (index, mut item) in items.into_iter().enumerate() {
                        let name = string(&item, "name").to_owned();
                        if name.is_empty() || inputs.contains_key(&name) {
                            return Err(invalid("输入变量名为空或重复"));
                        }
                        if row_indices[row_arguments.len()] == index {
                            row_arguments.push(name.clone());
                        }
                        let value = item.get_mut("source").map(Value::take).unwrap_or_default();
                        inputs.insert(name, value);
                    }
                }
                Some(Value::Object(object)) => inputs = object,
                _ => {}
            }
            let script = string(&config, "script");
            if script.trim().is_empty() {
                return Err(invalid("Python 脚本为空"));
            }
            let path = runtime;
            let mut options = json!({"script":script, "_rowArguments":row_arguments});
            options["inputs"] = Value::Object(inputs);
            options["inputColumns"] = upstream
                .get_mut("columns")
                .map(Value::take)
                .unwrap_or_default();
            options["inputRows"] = upstream
                .get_mut("rows")
                .map(Value::take)
                .unwrap_or_default();
            let manifest = collector::CollectorManifest {
                task_id: date.replace('-', ""),
                run_id: identity.to_owned(),
                adapter: "workflow-python".into(),
                target: "local".into(),
                options,
            };
            let events = collector::run_python(PathBuf::from(path), manifest, environment)
                .await
                .map_err(invalid)?;
            let mut result = json!({});
            let mut rows = Vec::new();
            let mut messages = Vec::new();
            for event in events {
                match event {
                    collector::CollectorEvent::PythonResult { outputs } => {
                        if !outputs.is_object() {
                            return Err(invalid("main 必须返回字典"));
                        }
                        result = outputs;
                    }
                    collector::CollectorEvent::RowBatch { rows: batch, .. } => rows.extend(batch),
                    collector::CollectorEvent::Warning { message, .. } => messages.push(message),
                    collector::CollectorEvent::Error { message, .. } => {
                        return Err(invalid(message));
                    }
                    _ => {}
                }
            }
            if !messages.is_empty() {
                result["_logs"] = json!(messages);
            }
            if !rows.is_empty() {
                result["rows"] = Value::Array(rows);
            }
            if let Some(outputs) = config.get("outputs").and_then(Value::as_array) {
                for output in outputs {
                    let name = string(output, "name");
                    let value = result
                        .get(name)
                        .ok_or_else(|| invalid(format!("脚本缺少输出：{name}")))?;
                    let valid = match string(output, "type") {
                        "String" => value.is_string(),
                        "Number" => value.is_number(),
                        "Boolean" => value.is_boolean(),
                        "Array" => value.is_array(),
                        "Object" => value.is_object(),
                        _ => true,
                    };
                    if !valid {
                        return Err(invalid(format!("输出类型不匹配：{name}")));
                    }
                }
            }
            if let Some(rows) = result["rows"].as_array()
                && result.get("rowCount").is_none()
            {
                result["rowCount"] = json!(rows.len());
            }
            Ok(result)
        }
        "excel-write" => {
            if !upstream["rows"].is_array() {
                return Err(invalid("写入 Excel 需要上游输出 rows 数组"));
            }
            config["rows"] = upstream["rows"].take();
            config["columns"] = upstream
                .get_mut("columns")
                .map(Value::take)
                .unwrap_or_default();
            config["preview"] = json!(preview);
            worker(runtime, "excel-write", config, environment).await
        }
        "write" => {
            let rows = upstream["rows"]
                .as_array()
                .ok_or_else(|| invalid("写入节点需要一个直接上游节点输出 rows 数组"))?;
            if !string(&config, "datasetId").is_empty()
                || !string(&config, "datasetName").is_empty()
            {
                return write_dataset(
                    state,
                    &config,
                    upstream["rows"].take(),
                    identity,
                    date,
                    preview,
                )
                .await;
            }
            if preview {
                if config["mode"] == "period-replace" {
                    validate_period(&config, rows, date)?;
                }
                let mut detail = json!({"rowCount":rows.len()});
                if string(&config, "databasePath").is_empty() || string(&config, "table").is_empty()
                {
                    detail["reason"] = json!("尚未选择目标表，仅测试上游数据");
                }
                return Ok(detail);
            }
            let rows = upstream["rows"].take();
            if config["mode"] == "period-replace" {
                return Err(invalid("按账期覆盖须选择业务数据库和数据表"));
            }
            if string(&config, "databasePath").is_empty() {
                return Err(invalid("请选择目标数据集或指定本机数据库路径"));
            }
            config["rows"] = rows;
            config["idempotencyKey"] = json!(identity);
            worker(runtime, "write", config, environment).await
        }
        "system-source" => sources::system(state, &config).await,
        "merge-rows" => merge_rows(upstream),
        "report-analysis" => agent::execute_report_workflow(state, runtime, &config).await,
        "spreadsheet-source" | "text-source" | "json-source" => {
            let source_kind = kind(node).to_owned();
            let result = tokio::task::spawn_blocking(move || {
                sources::prepare_file_source(&source_kind, config)
            })
            .await
            .map_err(|e| invalid(e.to_string()))??;
            match result {
                sources::FileSource::Ready(value) => Ok(value),
                sources::FileSource::Parse(config) => {
                    worker(runtime, kind(node), config, environment).await
                }
            }
        }
        "sql" | "excel" => worker(runtime, kind(node), config, environment).await,
        "condition" => evaluate_condition(config, upstream),
        other => Err(invalid(format!("未注册的节点：{other}"))),
    }
}

fn evaluate_condition(config: Value, mut upstream: Value) -> Result<Value> {
    let field = string(&config, "field");
    if field.trim().is_empty() {
        return Err(invalid("请填写判断字段"));
    }
    let op = config["op"].as_str().unwrap_or("exists");
    if !matches!(
        op,
        "exists" | "eq" | "neq" | "contains" | "gt" | "gte" | "lt" | "lte"
    ) {
        return Err(invalid("不支持的条件运算符"));
    }
    let matches = |row: &Value| {
        let Some(actual) = row.get(field) else {
            return false;
        };
        let expected = &config["value"];
        let number = |v: &Value| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok());
        let equal = actual == expected
            || (!actual.is_string()
                && expected
                    .as_str()
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .as_ref()
                    == Some(actual));
        match op {
            "exists" => !actual.is_null(),
            "eq" => equal,
            "neq" => !equal,
            "contains" => actual
                .as_str()
                .zip(expected.as_str())
                .is_some_and(|(a, b)| a.contains(b)),
            _ => number(actual)
                .zip(number(expected))
                .is_some_and(|(a, b)| match op {
                    "gt" => a > b,
                    "gte" => a >= b,
                    "lt" => a < b,
                    _ => a <= b,
                }),
        }
    };
    if config["mode"] == "filter" {
        let rows = upstream["rows"]
            .as_array_mut()
            .ok_or_else(|| invalid("筛选需要 rows 数组"))?;
        rows.retain(matches);
        let mut output = json!({"rowCount":rows.len(),"columns":upstream["columns"]});
        output["rows"] = upstream["rows"].take();
        return Ok(output);
    }
    let subject = match upstream["rows"].as_array() {
        Some(rows) => rows.first(),
        None => Some(&upstream),
    };
    if subject.is_some_and(matches) {
        Ok(upstream)
    } else {
        Err(TransportError::validation(
            "workflow_not_ready",
            "条件未满足，流程已停止",
        ))
    }
}

fn period_succeeded(runs: &[Value], id: &str, date: &str) -> bool {
    runs.iter().any(|r| {
        string(r, "jobId") == id
            && string(r, "state") == "succeeded"
            && string(r, "taskdate") == date
    })
}
fn slot_attempted(runs: &[Value], id: &str, slot: i64) -> bool {
    runs.iter()
        .any(|r| string(r, "jobId") == id && r.get("slot").and_then(Value::as_i64) == Some(slot))
}

fn scheduled_date(schedule: &Value, day: time::Date) -> Option<time::Date> {
    let offset = schedule["dateOffsetDays"].as_i64().unwrap_or(-1);
    let days = i32::try_from(offset).ok()?;
    day.checked_add(Duration::days(i64::from(days)))
}

fn report_analysis_only(nodes: &[Value]) -> bool {
    nodes.iter().any(|node| kind(node) == "report-analysis")
        && nodes
            .iter()
            .all(|node| matches!(kind(node), "start" | "end" | "report-analysis"))
}

pub(crate) async fn run(state: &AppState, manager: &DacpManager, request: Value) -> Result<Value> {
    run_in_scope(state, manager, request, None).await
}

async fn run_in_scope(
    state: &AppState,
    manager: &DacpManager,
    request: Value,
    expected: Option<&Path>,
) -> Result<Value> {
    let _execution = EXECUTION_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let root = root(state, manager).await?;
    let id = string(&request, "jobId");
    let now = OffsetDateTime::now_utc();
    let today = local_time(now).date();
    if expected.is_some_and(|path| path != root) {
        return Err(invalid("登录状态变化，流程已停止"));
    }
    let job = store::read(&root, |store| {
        store.jobs.iter().find(|j| string(j, "id") == id).cloned()
    })?
    .ok_or_else(|| invalid("本机流程不存在，请先下载云端流程"))?;
    let nodes = validate_job(&job)?;
    let flow = &job["flow"];
    let schedule = &flow["schedule"];
    let scheduled = request.get("scheduled") == Some(&json!(true));
    let date = if !string(&request, "date").is_empty() {
        parse_date(string(&request, "date"))?
    } else {
        scheduled_date(schedule, today).ok_or_else(|| invalid("账期超出支持范围"))?
    };
    let date = iso_date(date);
    let run_day = iso_date(today);
    let previous_success = store::read(&root, |store| period_succeeded(&store.runs, id, &date))?;
    let analysis_only = report_analysis_only(&nodes);
    if previous_success
        && (!analysis_only || scheduled && string(schedule, "mode") == "daily-until-success")
    {
        return Ok(json!({"state":"already_succeeded","taskdate":date,"rowCount":0}));
    }
    let slot = if scheduled {
        if job.get("enabled") != Some(&json!(true)) {
            return Ok(json!({"state":"disabled"}));
        }
        let Some(slot) = due_slot(schedule, now)? else {
            return Ok(json!({"state":"not_due"}));
        };
        if store::read(&root, |store| slot_attempted(&store.runs, id, slot))? {
            return Ok(json!({"state":"not_due"}));
        }
        Some(slot)
    } else {
        None
    };
    let run_id = uuid::Uuid::new_v4().to_string();
    let mut record = json!({"id":run_id,"jobId":id,"name":job["name"],"scope":"local","state":"running","taskdate":date,"runDate":run_day,"slot":slot,"startedAt":now.unix_timestamp(),"nodes":[]});
    change(&root, |store, delta| {
        for r in &store.runs {
            if string(r, "state") == "running" {
                let mut r = r.clone();
                r["state"] = json!("interrupted");
                r["error"] = json!("上次运行中断，将在下一时点重试");
                delta.run(r);
            }
        }
        delta.run(record.clone());
        Ok(())
    })?;
    let result = execute(
        state,
        manager,
        flow,
        nodes,
        scheduled || request["summaryOnly"] == true,
        &root,
        id,
        &date,
        &run_day,
        &mut record,
        false,
        None,
        None,
    )
    .await;
    record["finishedAt"] = json!(OffsetDateTime::now_utc().unix_timestamp());
    match &result {
        Ok(value) => {
            record["state"] = json!("succeeded");
            record["rows"] = value["rowCount"].clone();
        }
        Err(error) => {
            record["state"] = json!(if error.code == "workflow_not_ready" {
                "waiting"
            } else {
                "failed"
            });
            record["error"] = json!(error.message);
        }
    }
    change(&root, |store, delta| {
        if let Some(j) = store.jobs.iter().find(|j| string(j, "id") == id) {
            let mut j = j.clone();
            j["status"] = record["state"].clone();
            delta.job(j);
        }
        delta.run(record);
        Ok(())
    })?;
    result.map(|mut value| {
        value["runId"] = json!(run_id);
        value["state"] = json!("succeeded");
        value
    })
}

async fn execute(
    state: &AppState,
    manager: &DacpManager,
    flow: &Value,
    nodes: Vec<Value>,
    summary_only: bool,
    root: &Path,
    job_id: &str,
    date: &str,
    run_day: &str,
    record: &mut Value,
    preview: bool,
    progress: Option<&tauri::ipc::Channel<Value>>,
    agent_test: Option<&AgentWorkflowTest>,
) -> Result<Value> {
    let nodes = if let Some(test) = agent_test {
        test.select(flow, nodes)?
    } else {
        nodes
    };
    let needs_worker = nodes.iter().any(|node| match kind(node) {
        "python" => {
            agent_test.is_none() && !(preview && node["data"]["config"]["skipTest"] == true)
        }
        "sql" | "report-analysis" => true,
        "text-source" | "json-source" => {
            agent_test.is_none() && node["data"]["config"]["pathsOnly"] != true
        }
        "excel" => !preview,
        "excel-write" => agent_test.is_none(),
        "write" => !preview && !string(&node["data"]["config"], "databasePath").is_empty(),
        _ => false,
    });
    let (runtime, environment) = if needs_worker {
        (
            configured_runtime(state, manager).await?,
            crate::environment::for_workflow(state, manager).await?,
        )
    } else {
        (String::new(), BTreeMap::new())
    };
    let mut outputs = BTreeMap::new();
    let mut skipped_nodes = HashSet::new();
    let mut test_steps = Vec::new();
    let mut rows_written = 0u64;
    let mut market_route: Option<(String, String)> = None;
    let edges = flow["edges"].as_array().unwrap();
    let dates = DateVariables::new(parse_date(date)?);
    let dependencies = Dependencies::new(edges, &nodes, summary_only, &flow["dacp"]);
    let mut last_id = "";
    for (index, node) in nodes.iter().enumerate() {
        if crate::workflow::root(state, manager).await? != root {
            return Err(invalid("登录状态变化，流程已停止"));
        }
        let id = string(node, "id");
        let parents = dependencies
            .parents
            .get(id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        last_id = id;
        let mut report = |state: &str, detail: Value| {
            let output = json!({"nodeId":id,"state":state,"detail":detail});
            if let Some(channel) = progress {
                let _ = channel.send(output.clone());
            }
            if agent_test.is_some() && state != "running" {
                test_steps.push(output);
            }
        };
        if agent_test.is_some() && !AgentWorkflowTest::allows(kind(node)) {
            skipped_nodes.insert(id.to_owned());
            report(
                "skipped",
                json!({"reason":"Agent 测试只执行读取、统计和判断节点"}),
            );
            continue;
        }
        if preview && parents.iter().any(|parent| skipped_nodes.contains(*parent)) {
            skipped_nodes.insert(id.to_owned());
            report(
                "skipped",
                json!({"reason":"上游操作已跳过，本次没有可用的执行结果"}),
            );
            continue;
        }
        report("running", Value::Null);
        let started = OffsetDateTime::now_utc().unix_timestamp();
        let timer = std::time::Instant::now();
        let result = async {
            let raw = &node["data"]["config"];
            let mut config = if raw.is_object() {
                raw.clone()
            } else {
                json!({})
            };
            let skip_script = preview && kind(node) == "python" && raw["skipTest"] == true;
            if skip_script || (preview && kind(node) == "excel") {
                return Ok(json!({}));
            }
            if kind(node) == "source" {
                let shared = flow["dacp"]
                    .as_object()
                    .ok_or_else(|| invalid("请在流程设置中配置 DACP 连接"))?;
                let mut source = json!({"sql":raw["sql"]});
                for key in [
                    "dsName",
                    "dsSchema",
                    "env",
                    "runEnv",
                    "teamName",
                    "queueName",
                    "limit",
                ] {
                    if let Some(value) = shared.get(key) {
                        source[key] = value.clone();
                    }
                }
                // All market nodes use the same connection, including a successful
                // failover. Keep it local to this run, never edit the saved flow.
                if let Some((market, env)) = &market_route {
                    source["dsName"] = json!(market);
                    source["env"] = json!(env);
                }
                config = source;
            }
            if matches!(kind(node), "write" | "excel-write") {
                if let Some(object) = config.as_object_mut() {
                    object.remove("rows");
                }
            }
            if let Some(obj) = config.as_object_mut() {
                obj.remove("script");
                obj.remove("code");
            }
            if kind(node) == "python" {
                let indices = prepare_python_inputs(&mut config, parents, &outputs);
                config["_rowIndices"] = json!(indices);
            }
            if kind(node) == "report-analysis" {
                // Expand the current period in applied filters. The saved report
                // identity, version and literal {{...}} in filters stay untouched.
                if let Some(query) = config.pointer_mut("/applied/query") {
                    dates.expand_values(query)?;
                }
                if let Some(analyses) = config.get_mut("analyses") {
                    dates.expand_values(analyses)?;
                }
            } else {
                config = resolve_config(&config, &outputs, &dates, "")?;
            }
            if agent_test.is_some() && matches!(kind(node), "source" | "sql") {
                let sql = agent_test::read_only_sql(string(&config, "sql"))?;
                config["sql"] = json!(sql);
                config["agentReadOnly"] = json!(true);
            }
            for field in ["script", "code"] {
                if let Some(text) = raw.get(field).and_then(Value::as_str) {
                    config[field] = Value::String(dates.expand(text, true)?);
                }
            }
            let upstream = if kind(node) == "start" {
                json!({"taskid":date.replace('-',""),"taskdate":date,"runDate":run_day})
            } else {
                let consume = matches!(
                    kind(node),
                    "condition" | "merge-rows" | "write" | "excel-write" | "python" | "end"
                );
                node_input(&mut outputs, parents, &dependencies, index, consume)
            };
            for previous in &dependencies.release[index] {
                outputs.remove(previous);
            }
            let identity = format!("{job_id}:{date}:{id}");
            execute_node(
                state,
                manager,
                node,
                config,
                upstream,
                &runtime,
                &environment,
                &identity,
                date,
                preview,
            )
            .await
        }
        .await;
        match &result {
            Ok(value) => {
                if kind(node) == "source"
                    && let (Some(name), Some(env)) =
                        (value["dsName"].as_str(), value["env"].as_str())
                {
                    market_route = Some((name.to_owned(), env.to_owned()));
                }
                let skipped = preview
                    && (matches!(kind(node), "write" | "excel" | "excel-write")
                        || node.pointer("/data/config/skipTest") == Some(&Value::Bool(true)));
                if skipped {
                    skipped_nodes.insert(id.to_owned());
                }
                if progress.is_some() || agent_test.is_some() {
                    let sample = preview_sample(if skipped { &Value::Null } else { value });
                    let mut detail = json!({"sample":sample,"rowCount":output_rows(value)});
                    if kind(node) == "source"
                        && let Some((market, env)) = &market_route
                    {
                        let label = if env == "prod" { "生产" } else { "开发" };
                        detail["route"] = json!(format!("本次使用 {market}（{label}）"));
                    }
                    if skipped && value["reason"].is_string() {
                        detail["reason"] = value["reason"].clone();
                    } else if skipped && let Some(count) = output_rows(value) {
                        detail["reason"] = json!(format!("已校验 {count} 行，测试未写入"));
                    }
                    if !matches!(kind(node), "start" | "end")
                        && let Some(check) = agent_test.and_then(|test| test.check_rows(id, value))
                    {
                        detail["check"] = check;
                    }
                    if agent_test.is_some()
                        && let Some(rows) = value["rows"].as_array()
                    {
                        let preflight = flow["nodes"].as_array().into_iter().flatten()
                            .filter(|sink| {
                                kind(sink) == "write"
                                    && sink.pointer("/data/config/mode").and_then(Value::as_str) == Some("period-replace")
                                    && edges.iter().any(|edge| string(edge, "source") == id && string(edge, "target") == string(sink, "id"))
                            })
                            .map(|sink| {
                                let validation = validate_period(&sink["data"]["config"], rows, date);
                                json!({"nodeId":sink["id"],"label":sink["data"]["label"],"ok":validation.is_ok(),
                                    "error":validation.err().map(|error| error.message)})
                            })
                            .collect::<Vec<_>>();
                        if !preflight.is_empty() {
                            detail["writePreflight"] = json!(preflight);
                        }
                    }
                    report(if skipped { "skipped" } else { "succeeded" }, detail);
                }
            }
            Err(error) => report(
                if error.code == "workflow_not_ready" {
                    "waiting"
                } else {
                    "failed"
                },
                json!({"error":error.message}),
            ),
        }
        if !preview {
            let mut log = match &result {
                Ok(value) => {
                    json!({"nodeId":id,"label":node.pointer("/data/label"),"state":"succeeded","startedAt":started,"finishedAt":OffsetDateTime::now_utc().unix_timestamp(),"rowCount":output_rows(value),"path":value["path"],"alreadyCommitted":value["alreadyCommitted"],"uploadId":value["uploadId"],"commitKey":value["commitKey"],"messages":value["_logs"]})
                }
                Err(error) => {
                    json!({"nodeId":id,"label":node.pointer("/data/label"),"state":if error.code=="workflow_not_ready"{"waiting"}else{"failed"},"error":error.message,"startedAt":started,"finishedAt":OffsetDateTime::now_utc().unix_timestamp()})
                }
            };
            if kind(node) == "source"
                && let Some((market, env)) = &market_route
            {
                log["dsName"] = json!(market);
                log["env"] = json!(env);
            }
            if kind(node) == "report-analysis"
                && let Ok(value) = &result
            {
                log["analysis"] = json!({"report":value["report"], "totalRows":value["totalRows"],
                "analyzedRows":value["analyzedRows"], "complete":value["complete"], "results":value["analyses"]});
            }
            log["durationMs"] = json!(timer.elapsed().as_millis() as u64);
            record["nodes"].as_array_mut().unwrap().push(log);
            change(root, |_, delta| {
                delta.run(record.clone());
                Ok(())
            })?;
        }
        if agent_test.is_some() && result.is_err() {
            skipped_nodes.insert(id.to_owned());
            continue;
        }
        let output = result?;
        if matches!(kind(node), "write" | "excel-write") {
            rows_written += output["rowCount"].as_u64().unwrap_or(0);
        }
        if !summary_only || dependencies.last_use.contains_key(id) {
            outputs.insert(id.to_owned(), output);
        }
    }
    let mut result = json!({"taskdate":date,"rowCount":rows_written});
    if agent_test.is_some() {
        result["steps"] = Value::Array(test_steps);
    } else if !summary_only {
        result["rows"] = Value::Array(
            outputs
                .get(last_id)
                .and_then(|v| v["rows"].as_array())
                .cloned()
                .unwrap_or_default(),
        );
        result["outputs"] = Value::Object(outputs.into_iter().collect());
    }
    Ok(result)
}

fn output_rows(value: &Value) -> Option<usize> {
    value["rows"]
        .as_array()
        .map(Vec::len)
        .or_else(|| value["rowCount"].as_u64().map(|n| n as usize))
}

// Enforce the UI budget while serializing borrowed rows. Cutting an encoded
// string in the middle of a cell would leave the inspector with invalid JSON.
fn preview_sample(value: &Value) -> String {
    use serde::ser::{SerializeMap, Serializer};
    const LIMIT: usize = 4000;
    let mut buffer = [0u8; LIMIT * 4];
    let mut cursor = std::io::Cursor::new(&mut buffer[..]);
    let serialize = |out: &mut std::io::Cursor<&mut [u8]>| -> serde_json::Result<()> {
        let Some(fields) = value.as_object() else {
            return serde_json::to_writer(out, value);
        };
        let mut writer = serde_json::Serializer::new(out);
        let mut map = writer.serialize_map(None)?;
        for (key, item) in fields {
            if key == "_logs" || key == "sql" && fields.contains_key("rows") {
                continue;
            }
            if key == "rows"
                && let Some(rows) = item.as_array()
            {
                map.serialize_entry(key, &rows[..rows.len().min(5)])?;
            } else {
                map.serialize_entry(key, item)?;
            }
        }
        map.end()
    };
    if serialize(&mut cursor).is_ok() {
        let bytes = cursor.position() as usize;
        if let Ok(sample) = std::str::from_utf8(&cursor.get_ref()[..bytes])
            && sample.chars().count() <= LIMIT
        {
            return sample.to_owned();
        }
    }

    // Show as many whole cells of a wide row as will fit. Label omissions
    // explicitly and never mutate the actual values sent downstream.
    let mut small = json!({"truncated":true});
    if let Some(rows) = value.get("rows").and_then(Value::as_array) {
        let mut sample = Vec::new();
        let mut remaining = LIMIT - 100;
        for row in rows.iter().take(5) {
            let Some(fields) = row.as_object() else { break };
            let mut record = serde_json::Map::new();
            for (name, item) in fields {
                if name.len() > 512 || remaining < 12 {
                    break;
                }
                let key = json!(name).to_string().chars().count();
                if key + 8 > remaining {
                    break;
                }
                cursor.set_position(0);
                let cost = if serde_json::to_writer(&mut cursor, item).is_ok() {
                    let s = &cursor.get_ref()[..cursor.position() as usize];
                    std::str::from_utf8(s)
                        .map(|s| s.chars().count())
                        .unwrap_or(LIMIT)
                } else {
                    LIMIT
                };
                let available = remaining - key - 2;
                if cost <= available {
                    record.insert(name.clone(), item.clone());
                    remaining -= cost + key + 2;
                } else {
                    let head = item
                        .as_str()
                        .unwrap_or_default()
                        .chars()
                        .take(((available - 3) / 6).min(250))
                        .collect::<String>();
                    let cell = json!(format!("{head}…"));
                    remaining -= key + 2 + cell.to_string().chars().count();
                    record.insert(name.clone(), cell);
                }
            }
            if record.is_empty() {
                break;
            }
            let partial = record.len() != fields.len();
            sample.push(Value::Object(record));
            if partial {
                break;
            }
        }
        small["rows"] = Value::Array(sample);
    } else if let Some(text) = value.as_str() {
        let prefix = text.chars().take(LIMIT - 3).collect::<String>();
        let cut = json!(format!("{prefix}…")).to_string();
        if cut.chars().count() <= LIMIT {
            return cut;
        }
    } else if let Some(fields) = value.as_object() {
        small["fields"] = json!(
            fields
                .keys()
                .filter(|name| *name != "_logs" && name.len() <= 60)
                .take(10)
                .collect::<Vec<_>>()
        );
    }
    small.to_string()
}

fn node_input(
    outputs: &mut BTreeMap<String, Value>,
    parents: &[&str],
    dependencies: &Dependencies<'_>,
    index: usize,
    consume: bool,
) -> Value {
    let mut inputs = Vec::with_capacity(parents.len());
    for (pos, &parent) in parents.iter().enumerate() {
        let last = dependencies.last_use.get(parent) == Some(&index);
        let value = if last && !parents[pos + 1..].contains(&parent) {
            outputs.remove(parent)
        } else if consume {
            outputs.get(parent).cloned()
        } else {
            None
        };
        if consume && let Some(value) = value {
            inputs.push(value);
        }
    }
    if inputs.len() == 1 {
        inputs.pop().unwrap()
    } else {
        let mut value = json!({});
        value["inputs"] = Value::Array(inputs);
        value
    }
}

pub(crate) async fn preview(
    state: &AppState,
    manager: &DacpManager,
    flow: Value,
    selected_date: Option<&str>,
    progress: Option<&tauri::ipc::Channel<Value>>,
    agent_test: Option<&AgentWorkflowTest>,
) -> Result<Value> {
    if agent_test.is_some() {
        agent::authorize_report_workflow(state).await?;
    }
    let root = root(state, manager).await?;
    let today = local_time(OffsetDateTime::now_utc()).date();
    let date = iso_date(preview_date(&flow, today, selected_date, agent_test)?);
    let flow = if agent_test.is_some_and(|test| test.probe_dacp) {
        json!({"dacp":flow["dacp"],"nodes":[
            {"id":"start","data":{"kind":"start"}},
            {"id":"dacp-probe","data":{"kind":"source","label":"集市连接","config":{"sql":"SELECT 1 AS connected"}}},
            {"id":"end","data":{"kind":"end"}}
        ],"edges":[{"source":"start","target":"dacp-probe"},{"source":"dacp-probe","target":"end"}]})
    } else {
        flow
    };
    let mut record = json!({"nodes":[]});
    execute(
        state,
        manager,
        &flow,
        plan(&flow)?,
        progress.is_some() || agent_test.is_some(),
        &root,
        "preview",
        &date,
        &iso_date(today),
        &mut record,
        true,
        progress,
        agent_test,
    )
    .await
}

fn preview_date(
    flow: &Value,
    today: time::Date,
    selected: Option<&str>,
    agent_test: Option<&AgentWorkflowTest>,
) -> Result<time::Date> {
    if let Some(date) = selected.filter(|value| !value.trim().is_empty()) {
        return parse_date(date.trim());
    }
    let relative_yesterday = agent_test
        .is_some_and(|test| test.date_preset == Some(agent_test::TestDatePreset::Yesterday));
    let offset = if relative_yesterday {
        -1
    } else {
        flow.pointer("/schedule/dateOffsetDays")
            .and_then(Value::as_i64)
            .unwrap_or(-1)
    };
    let offset = time::Duration::DAY
        .checked_mul(i32::try_from(offset).map_err(|_| invalid("账期偏移无效"))?)
        .ok_or_else(|| invalid("账期偏移无效"))?;
    today
        .checked_add(offset)
        .ok_or_else(|| invalid("账期超出支持范围"))
}

pub(crate) fn agent_workflow_calendar() -> Value {
    let today = local_time(OffsetDateTime::now_utc()).date();
    json!({"timezone":"Asia/Shanghai", "today":iso_date(today), "yesterday":iso_date(today - time::Duration::DAY)})
}
fn due_jobs(store: &Store, now: OffsetDateTime) -> Vec<String> {
    let today = local_time(now).date();
    store
        .jobs
        .iter()
        .filter_map(|job| {
            let schedule = &job["flow"]["schedule"];
            if job["enabled"] != true || schedule["enabled"] != true {
                return None;
            }
            let slot = due_slot(schedule, now).ok()??;
            let id = string(job, "id");
            if slot_attempted(&store.runs, id, slot) {
                return None;
            }
            let date = iso_date(scheduled_date(schedule, today)?);
            let nodes = plan(&job["flow"]).ok()?;
            if period_succeeded(&store.runs, id, &date)
                && (schedule["mode"] == "daily-until-success" || !report_analysis_only(&nodes))
            {
                return None;
            }
            Some(id.to_owned())
        })
        .collect()
}

pub(crate) async fn tick(state: &AppState, manager: &DacpManager) -> Result<()> {
    let scope = root(state, manager).await?;
    let now = OffsetDateTime::now_utc();
    let due = store::read(&scope, |store| due_jobs(store, now))?;
    for id in due {
        // Recheck the owner, definition, current slot and period under the execution lock.
        let _ = run_in_scope(
            state,
            manager,
            json!({"jobId":id,"scheduled":true}),
            Some(&scope),
        )
        .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_direct_rows_use_one_wire_copy_without_changing_other_references() {
        let outputs = BTreeMap::from([("a".to_owned(), json!({"rows":[{"n":12}]}))]);
        let mut config = json!({"inputs":[
            {"name":"rows","source":"{{ a.rows }}"},
            {"name":"value","source":"{{a.rows.0.n}}"},
            {"name":"limit","source":"5"},
            {"name":"other","source":"{{a.rows}}"}
        ]});
        assert!(prepare_python_inputs(&mut config.clone(), &["a", "b"], &outputs).is_empty());
        assert_eq!(prepare_python_inputs(&mut config, &["a"], &outputs), [0, 3]);
        let result = resolve(&config, &outputs, "2026-12-08").unwrap();
        assert!(result["inputs"][0]["source"].is_null());
        assert_eq!(result["inputs"][1]["source"], 12);
        assert_eq!(result["inputs"][2]["source"], 5);
        assert_eq!(outputs["a"]["rows"][0]["n"], 12);
    }

    #[test]
    fn daily_and_cron_slots_use_a_stable_beijing_minute() {
        let now = parse_date("20261106")
            .unwrap()
            .with_hms(2, 15, 37)
            .unwrap()
            .assume_utc();
        let minute = now.unix_timestamp() - 37;
        let cron = json!({"enabled":true, "expression":"15 10 * * *"});
        assert_eq!(due_slot(&cron, now).unwrap(), Some(minute));
        assert_eq!(due_slot(&cron, now + Duration::minutes(1)).unwrap(), None);
        let daily = json!({"enabled":true, "dailyAt":"08:00"});
        assert_eq!(due_slot(&daily, now).unwrap(), Some(minute - 135 * 60));
        assert_eq!(due_slot(&daily, now - Duration::hours(3)).unwrap(), None);
    }

    #[test]
    fn literal_braces_do_not_trigger_recursive_interpolation() {
        let outputs = BTreeMap::from([("x".to_owned(), json!({"raw":"{{x.raw}}","n":4}))]);
        assert_eq!(
            resolve(&json!("{{x.n}}-{{x.raw}}!"), &outputs, "2026-12-08").unwrap(),
            "4-{{x.raw}}!"
        );
        assert!(resolve(&json!("{{x.n"), &outputs, "2026-12-08").is_err());
    }

    #[test]
    fn summary_consumes_only_the_final_branch_and_preserves_merge_order() {
        let edges = json!([{"source":"a","target":"first"},{"source":"b","target":"join"},{"source":"a","target":"join"}]);
        let nodes = json!([{"id":"a"},{"id":"b"},{"id":"first"},{"id":"join"}]);
        let deps = Dependencies::new(
            edges.as_array().unwrap(),
            nodes.as_array().unwrap(),
            true,
            &Value::Null,
        );
        let mut outputs = BTreeMap::from([
            ("a".into(), json!({"rows":[{"n":1}]})),
            ("b".into(), json!({"rows":[{"n":2}]})),
        ]);
        let first = node_input(&mut outputs, &deps.parents["first"], &deps, 2, true);
        assert_eq!(first["rows"][0]["n"], 1);
        assert_eq!(outputs.len(), 2);
        let joined = node_input(&mut outputs, &deps.parents["join"], &deps, 3, true);
        assert_eq!(
            merge_rows(joined).unwrap()["rows"],
            json!([{"n":2},{"n":1}])
        );
        assert!(outputs.is_empty());
    }

    #[test]
    fn log_pages_filter_before_slicing_without_losing_history() {
        let runs = (0..105)
            .map(|n| {
                json!({"id":n,"name":"日报","jobId": if n % 2==0 {"a"} else {"b"},
            "state":"succeeded","taskdate":"2026-12-08"})
            })
            .collect::<Vec<_>>();
        let result = filter_logs(
            &runs,
            &json!({"jobId":"a","page":2,"pageSize":20,"state":"succeeded","query":"日报 2026-12"}),
        );
        assert_eq!(result["total"], 53);
        assert_eq!(result["items"][0]["id"], 64);
        assert_eq!(result["items"][19]["id"], 26);
        assert_eq!(
            filter_logs(&runs, &json!({}))["items"]
                .as_array()
                .unwrap()
                .len(),
            105
        );
    }

    #[test]
    fn scheduler_filters_disabled_invalid_completed_and_already_attempted_jobs() {
        let day = parse_date("20261211").unwrap();
        let now = day
            .with_hms(9, 15, 2)
            .unwrap()
            .assume_offset(UtcOffset::from_hms(8, 0, 0).unwrap());
        let mut store = Store::default();
        for id in ["manual", "off", "bad", "done", "attempted", "due"] {
            let mut flow = graph();
            flow["schedule"] = json!({"enabled":id!="manual","expression":"15 9 * * 1-5"});
            if id == "bad" {
                flow["nodes"][1]["data"]["kind"] = json!("removed");
            }
            store
                .jobs
                .push(json!({"id":id,"enabled":id!="off","flow":flow}));
        }
        store
            .runs
            .push(json!({"jobId":"done","taskdate":"2026-12-10","state":"succeeded"}));
        store
            .runs
            .push(json!({"jobId":"attempted","slot":now.unix_timestamp()-2,"state":"failed"}));
        assert_eq!(due_jobs(&store, now), ["due"]);
        assert!(due_jobs(&store, now + Duration::minutes(1)).is_empty());
    }

    #[test]
    fn uploads_split_by_actual_json_size_and_count_before_writing() {
        assert_eq!(
            upload_chunks(&vec![json!({"id":1}); 10_001]).unwrap(),
            [10_000, 1]
        );
        assert!(upload_chunks(&vec![Value::Null; 100_001]).is_err());
        let row = json!({"city":"贵\n阳\t".repeat(110_000)});
        let wide = vec![row; 5];
        let mut offset = 0;
        let batches = upload_chunks(&wide).unwrap();
        assert!(batches.len() > 1);
        for count in batches {
            let request = json!({"offset":offset,"rows":&wide[offset..offset+count]});
            assert!(serde_json::to_vec(&request).unwrap().len() < 2 * 1024 * 1024);
            offset += count;
        }
        assert_eq!(offset, 5);
        assert!(upload_chunks(&[json!({"long":"汉".repeat(710_000)})]).is_err());
    }

    #[test]
    fn write_preflight_catches_missing_and_required_fields() {
        let schema = json!({"fields":[{"name":"id","nullable":false,"primaryKey":true},{"name":"city","nullable":true}]});
        let keys = vec!["id".to_owned()];
        assert!(check_target_fields(&schema, &keys, &[json!({"id":1})], "upsert").is_ok());
        assert!(
            check_target_fields(&schema, &keys, &[json!({"id":null})], "append")
                .unwrap_err()
                .message
                .contains("第 1 行")
        );
        assert!(
            check_target_fields(&schema, &["typo".to_owned()], &[], "append")
                .unwrap_err()
                .message
                .contains("typo")
        );
        assert!(
            check_target_fields(&schema, &["city".to_owned()], &[], "append")
                .unwrap_err()
                .message
                .contains("id")
        );
    }

    #[test]
    fn next_run_skips_attempted_slots_and_completed_periods() {
        let mut job = json!({"id":"daily","enabled":true,"flow":graph()});
        job["flow"]["schedule"] = json!({"enabled":true,"mode":"daily-until-success","startAt":"09:00","endAt":"18:00","intervalMinutes":60,"dateOffsetDays":-1});
        let day = parse_date("20261211").unwrap();
        let at = |day: time::Date, hour, minute| {
            local_time(OffsetDateTime::UNIX_EPOCH)
                .replace_date(day)
                .replace_time(time::Time::from_hms(hour, minute, 0).unwrap())
                .unix_timestamp()
        };
        let now = OffsetDateTime::from_unix_timestamp(at(day, 10, 20)).unwrap();
        let slot = at(day, 10, 0);
        assert_eq!(next_run_at(&job, &[], now), Some(slot));
        let failure = json!({"jobId":"daily","slot":slot,"taskdate":"2026-12-10","state":"failed"});
        assert_eq!(next_run_at(&job, &[failure], now), Some(at(day, 11, 0)));
        let success = json!({"jobId":"daily","taskdate":"2026-12-10","state":"succeeded"});
        assert_eq!(
            next_run_at(&job, &[success], now),
            Some(at(day.next_day().unwrap(), 9, 0))
        );
        job["enabled"] = json!(false);
        assert_eq!(next_run_at(&job, &[], now), None);
    }

    #[test]
    fn next_cron_run_respects_calendar_and_beijing_time() {
        let mut job = json!({"id":"cron","enabled":true,"flow":graph()});
        job["flow"]["schedule"] = json!({"enabled":true,"expression":"15,45 9 * * 1-5"});
        let now = parse_date("20261211")
            .unwrap()
            .with_hms(9, 46, 0)
            .unwrap()
            .assume_offset(UtcOffset::from_hms(8, 0, 0).unwrap());
        assert_eq!(
            next_run_at(&job, &[], now)
                .map(|slot| local_time(OffsetDateTime::from_unix_timestamp(slot).unwrap())),
            Some(now + Duration::days(3) - Duration::minutes(31)),
        );
        job["flow"]["schedule"]["expression"] = json!("0 9 31 2 *");
        assert_eq!(next_run_at(&job, &[], now), None);
        job["flow"]["schedule"]["enabled"] = json!(false);
        assert_eq!(next_run_at(&job, &[], now), None);
    }

    #[test]
    fn preview_samples_only_five_rows_without_changing_the_result() {
        let source = json!({"_logs":["private"],"rows":(1..=1000).collect::<Vec<_>>(),"other":2});
        let sample: Value = serde_json::from_str(&preview_sample(&source)).unwrap();
        assert_eq!(sample, json!({"rows":[1,2,3,4,5],"other":2}));
        assert_eq!(source["rows"].as_array().unwrap().len(), 1000);
        assert_eq!(preview_sample(&Value::Null), "null");
        let wide =
            json!({"rows":[{"a":"贵\n阳".repeat(9000),"n":7}],"sql":"secret","_logs":["secret"]});
        let text = preview_sample(&wide);
        assert!(text.chars().count() <= 4000 && !text.contains("secret"));
        let clipped = serde_json::from_str::<Value>(&text).unwrap();
        assert_eq!(clipped["truncated"], true);
        assert_eq!(clipped["rows"][0]["n"], 7);
        assert!(clipped["rows"][0]["a"].as_str().unwrap().ends_with('…'));
        assert_eq!(
            wide["rows"][0]["a"].as_str().unwrap().chars().count(),
            27000
        );
        assert_eq!(
            preview_sample(&json!("贵".repeat(5000))).chars().count(),
            4000
        );
    }

    #[test]
    fn workflow_preview_resolves_defaults_and_yesterday_across_months() {
        let today = parse_date("2027-01-01").unwrap();
        let default: AgentWorkflowTest = serde_json::from_value(json!({})).unwrap();
        let yesterday: AgentWorkflowTest =
            serde_json::from_value(json!({"datePreset":"yesterday"})).unwrap();
        let configured = json!({"schedule":{"dateOffsetDays":0}});
        assert_eq!(
            iso_date(preview_date(&json!({}), today, None, Some(&default)).unwrap()),
            "2026-12-31"
        );
        assert_eq!(
            preview_date(&configured, today, None, Some(&default)).unwrap(),
            today
        );
        let date = iso_date(preview_date(&configured, today, None, Some(&yesterday)).unwrap());
        assert_eq!(
            collector::expand_dates("${taskdate} ${taskid} ${d_taskid}", Some(&date)).unwrap(),
            "2026-12-31 20261231 2026-12-01"
        );
        assert_eq!(
            iso_date(
                preview_date(&configured, today, Some("2026-11-09"), Some(&yesterday)).unwrap()
            ),
            "2026-11-09"
        );
    }
    #[test]
    fn gate_can_check_query_or_script_outputs_and_stop_the_flow() {
        let gate = json!({"mode":"gate","op":"eq","field":"period","value":"20261208"});
        for input in [
            json!({"rows":[{"period":20261208}]}),
            json!({"period":"20261208"}),
        ] {
            assert_eq!(
                evaluate_condition(gate.clone(), input.clone()).unwrap(),
                input
            );
        }
        for missing in [json!({"rows":[]}), json!({"period":"20261207"})] {
            assert_eq!(
                evaluate_condition(gate.clone(), missing).unwrap_err().code,
                "workflow_not_ready"
            );
        }
    }

    #[test]
    fn write_rejects_two_direct_inputs_before_execution() {
        let mut flow = graph();
        flow["nodes"][2]["data"]["kind"] = json!("write");
        flow["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"end","data":{"kind":"end"}}));
        flow["edges"].as_array_mut().unwrap().extend([
            json!({"source":"s","target":"e"}),
            json!({"source":"e","target":"end"}),
        ]);
        assert!(plan(&flow).unwrap_err().message.contains("一个直接上游"));
    }
    #[test]
    fn retry_slots_persist_and_history_does_not_stop_today() {
        let s = json!({"enabled":true,"mode":"daily-until-success","startAt":"09:00","endAt":"23:00","intervalMinutes":60});
        let day = parse_date("20261209").unwrap();
        let at = |day: time::Date, h, m| {
            day.with_hms(h, m, 0)
                .unwrap()
                .assume_offset(UtcOffset::from_hms(8, 0, 0).unwrap())
        };
        let slot9 = due_slot(&s, at(day, 9, 0)).unwrap().unwrap();
        let mut runs = vec![
            json!({"jobId":"f","taskdate":"2026-11-23","runDate":"2026-12-09","state":"succeeded"}),
        ];
        assert!(!period_succeeded(&runs, "f", "2026-12-08"));
        assert!(!slot_attempted(&runs, "f", slot9));
        runs.push(json!({"jobId":"f","taskdate":"2026-12-08","state":"waiting","slot":slot9}));
        assert!(slot_attempted(
            &runs,
            "f",
            due_slot(&s, at(day, 9, 30)).unwrap().unwrap()
        ));
        let slot10 = due_slot(&s, at(day, 10, 0)).unwrap().unwrap();
        assert!(!slot_attempted(&runs, "f", slot10));
        runs.push(json!({"jobId":"f","taskdate":"2026-12-08","state":"succeeded","slot":slot10}));
        let restored: Vec<Value> =
            serde_json::from_str(&serde_json::to_string(&runs).unwrap()).unwrap();
        assert!(period_succeeded(&restored, "f", "2026-12-08"));
        assert!(!period_succeeded(&restored, "f", "2026-12-09"));
        assert!(!slot_attempted(
            &restored,
            "f",
            due_slot(&s, at(day.next_day().unwrap(), 9, 0))
                .unwrap()
                .unwrap()
        ));
    }
    #[test]
    fn cron_accepts_sunday_alias_and_unix_day_semantics() {
        let sunday = parse_date("20261213")
            .unwrap()
            .with_hms(9, 0, 0)
            .unwrap()
            .assume_utc();
        assert!(collector::cron_matches("0 9 * * 0", sunday));
        assert!(collector::cron_matches("0 9 * * 7", sunday));
        assert!(collector::cron_matches("0 9 1 * 0", sunday));
        assert!(!collector::cron_matches("0 9 * * 1-5", sunday));
        assert!(validate_cron("*/0 * * * *").is_err());
        assert!(validate_cron("0 25 * * *").is_err());
    }
    #[tokio::test]
    async fn python_protocol_preserves_outputs_and_prints() {
        let runtime = std::env::var("RIGHTDATA_TEST_PYTHON").unwrap_or_else(|_| "python".into());
        let manifest = collector::CollectorManifest {
            task_id: "test".into(),
            run_id: "test".into(),
            adapter: "workflow-python".into(),
            target: "test".into(),
            options: json!({"script":"def main(code):\n    print('统计完成')\n    return {'result': code}\n","inputs":{"code":"00123"}}),
        };
        let events = collector::run_python(PathBuf::from(runtime), manifest, &BTreeMap::new())
            .await
            .unwrap();
        assert!(events.iter().any(|event|matches!(event,collector::CollectorEvent::PythonResult{outputs} if outputs["result"]=="00123")));
        assert!(events.iter().any(|event|matches!(event,collector::CollectorEvent::Warning{message,..} if message.contains("统计完成"))));
    }
    fn graph() -> Value {
        json!({"nodes":[{"id":"s","data":{"kind":"start"}},{"id":"q","data":{"kind":"python"}},{"id":"e","data":{"kind":"end"}},{"id":"loose","data":{"kind":"write"}},{"id":"dead","data":{"kind":"write"}}],"edges":[{"source":"s","target":"q"},{"source":"q","target":"e"},{"source":"s","target":"dead"}]})
    }
    #[test]
    fn plan_excludes_isolated_and_dead_end_nodes() {
        let result = plan(&graph()).unwrap();
        assert_eq!(
            result.iter().map(|n| string(n, "id")).collect::<Vec<_>>(),
            vec!["s", "q", "e"]
        );
    }
    #[test]
    fn rejects_cycles_and_duplicate_ids() {
        let mut flow = graph();
        flow["edges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"source":"q","target":"q"}));
        assert!(plan(&flow).is_err());
        let mut flow = graph();
        flow["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"s","data":{"kind":"start"}}));
        assert!(plan(&flow).is_err());
    }
    #[test]
    fn resolves_typed_node_outputs() {
        let outputs = BTreeMap::from([("q".into(), json!({"rows":[{"城市":"贵阳","n":4}]}))]);
        assert_eq!(
            resolve(&json!("{{q.rows.0.n}}"), &outputs, "2026-12-08").unwrap(),
            json!(4)
        );
        assert_eq!(
            resolve(&json!("日报_${taskid}.xlsx"), &outputs, "2026-12-08").unwrap(),
            json!("日报_20261208.xlsx")
        );
        assert!(resolve(&json!("{{missing.rows}}"), &outputs, "2026-12-08").is_err());
    }
    #[test]
    fn hourly_slots_use_beijing_time_and_catch_up() {
        let s = json!({"enabled":true,"mode":"daily-until-success","startAt":"09:00","endAt":"23:00","intervalMinutes":60});
        let day = parse_date("20261209").unwrap();
        let at = |h, m| {
            day.with_hms(h, m, 0)
                .unwrap()
                .assume_offset(UtcOffset::from_hms(8, 0, 0).unwrap())
        };
        assert!(due_slot(&s, at(8, 59)).unwrap().is_none());
        assert_eq!(
            due_slot(&s, at(9, 58)).unwrap(),
            Some(at(9, 0).unix_timestamp())
        );
        assert_eq!(
            due_slot(&s, at(10, 0)).unwrap(),
            Some(at(10, 0).unix_timestamp())
        );
        assert!(due_slot(&s, at(23, 1)).unwrap().is_none());
    }
    #[test]
    fn journal_recovers_partial_last_write() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime/workflow-journal")
            .join(uuid::Uuid::new_v4().to_string());
        write_store(
            &root,
            &Store {
                jobs: vec![json!({"id":"one"})],
                runs: vec![],
            },
        )
        .unwrap();
        OpenOptions::new()
            .append(true)
            .open(root.join("workflows.journal"))
            .unwrap()
            .write_all(b"{broken")
            .unwrap();
        let mut store = read_store(&root).unwrap();
        assert_eq!(store.jobs.len(), 1);
        store.jobs.push(json!({"id":"two"}));
        write_store(&root, &store).unwrap();
        assert_eq!(read_store(&root).unwrap().jobs.len(), 2);
        fs::remove_dir_all(root).unwrap();
    }
}
