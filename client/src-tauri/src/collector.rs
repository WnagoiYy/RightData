use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::commands::require_trusted_window;
use crate::dacp::DacpManager;
use crate::error::{Result as CommandResult, TransportError};
use crate::models::{ApiRequestInput, ApiResponse};
use crate::storage::Storage;
use crate::transport::AppState;
use serde_json::{Value, json};
use tauri::Webview;
use time::{Date, Month, OffsetDateTime, UtcOffset};

const DACP_SQL_URL: &str = "http://135.10.141.31:9000/dacp/dataquery/runsqls";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectorManifest {
    pub task_id: String,
    pub run_id: String,
    pub adapter: String,
    pub target: String,
    pub options: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "camelCase")]
pub enum CollectorEvent {
    Manifest(CollectorManifest),
    Progress {
        completed: u64,
        total: Option<u64>,
    },
    Schema {
        fields: Vec<serde_json::Value>,
    },
    RowBatch {
        rows: Vec<serde_json::Value>,
        checkpoint: Option<String>,
    },
    PythonResult {
        outputs: serde_json::Value,
    },
    Warning {
        code: String,
        message: String,
    },
    Error {
        code: String,
        message: String,
        recoverable: bool,
    },
    Done {
        row_count: u64,
        checkpoint: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonCheck {
    pub path: String,
    pub version: String,
    pub dependencies: Vec<String>,
}

fn reject_sensitive(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => map.iter().any(|(key, value)| {
            let key = key.to_ascii_lowercase();
            key.contains("cookie")
                || key.contains("token")
                || key.contains("password")
                || key.contains("secret")
                || reject_sensitive(value)
        }),
        serde_json::Value::Array(values) => values.iter().any(reject_sensitive),
        _ => false,
    }
}

pub fn validate_manifest(manifest: &CollectorManifest) -> Result<(), String> {
    if manifest.task_id.trim().is_empty()
        || manifest.run_id.trim().is_empty()
        || manifest.adapter.trim().is_empty()
    {
        return Err("采集任务标识和适配器不能为空".into());
    }
    if reject_sensitive(&manifest.options) {
        return Err("采集流程定义不得包含凭据或敏感请求头".into());
    }
    Ok(())
}

pub async fn check_python(path: PathBuf) -> Result<PythonCheck, String> {
    let output = Command::new(&path)
        .arg("--version")
        .output()
        .await
        .map_err(|e| format!("Python 不可用: {e}"))?;
    if !output.status.success() {
        return Err("Python 版本检测失败".into());
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(PythonCheck {
        path: path.display().to_string(),
        version,
        dependencies: Vec::new(),
    })
}

pub async fn run_python(
    path: PathBuf,
    manifest: CollectorManifest,
) -> Result<Vec<CollectorEvent>, String> {
    validate_manifest(&manifest)?;
    let wrapper = r#"import sys,json
m=json.loads(sys.stdin.read())
events=[]
def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)
scope={'manifest':m,'emit':emit}
script=m.get('options',{}).get('script','')
exec(compile(script, 'collector.py', 'exec'), scope, scope)
main=scope.get('main')
if callable(main):
    inputs=m.get('options',{}).get('inputs',{})
    result=main(**inputs)
    if result is not None:
        print(json.dumps({'type':'pythonResult','payload':{'outputs':result}}, ensure_ascii=False), flush=True)
"#;
    let mut child = Command::new(path)
        .arg("-c")
        .arg(wrapper)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动采集适配器: {e}"))?;
    let payload = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&payload).await.map_err(|e| e.to_string())?;
        stdin.write_all(b"\n").await.map_err(|e| e.to_string())?;
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "采集适配器没有标准输出".to_string())?;
    let mut output = Vec::new();
    tokio::io::BufReader::new(stdout)
        .read_to_end(&mut output)
        .await
        .map_err(|e| e.to_string())?;
    let mut events = Vec::new();
    for line in String::from_utf8(output)
        .map_err(|_| "采集适配器输出不是 UTF-8".to_string())?
        .lines()
    {
        let event: CollectorEvent =
            serde_json::from_str(&line).map_err(|_| "采集适配器输出协议无效".to_string())?;
        events.push(event);
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("采集适配器异常退出".into());
    }
    Ok(events)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectorJobInput {
    pub id: Option<String>,
    pub name: String,
    pub source: String,
    pub table: String,
    pub enabled: bool,
    pub flow: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectorRunRecord {
    pub id: String,
    pub job_id: String,
    pub state: String,
    pub rows: Option<usize>,
    pub upload_state: Option<String>,
    pub error: Option<String>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

static RUNS: OnceLock<Mutex<Vec<CollectorRunRecord>>> = OnceLock::new();

fn runs() -> &'static Mutex<Vec<CollectorRunRecord>> {
    RUNS.get_or_init(|| Mutex::new(Vec::new()))
}

fn schedule_due(schedule: Option<&Value>, last_started: Option<&str>, now: OffsetDateTime) -> bool {
    let Some(schedule) = schedule else {
        return false;
    };
    let enabled = schedule
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return false;
    }
    let last = last_started
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let now_epoch = now.unix_timestamp();
    if let Some(seconds) = schedule.get("intervalSeconds").and_then(Value::as_i64) {
        return seconds > 0 && now_epoch.saturating_sub(last) >= seconds;
    }
    if let Some(interval) = schedule
        .as_str()
        .and_then(|value| value.strip_prefix("@every "))
    {
        let seconds = interval
            .trim_end_matches('s')
            .parse::<i64>()
            .ok()
            .unwrap_or(0);
        return seconds > 0 && now_epoch.saturating_sub(last) >= seconds;
    }
    if let Some(clock) = schedule.get("dailyAt").and_then(Value::as_str) {
        let parts: Vec<_> = clock.split(':').collect();
        if parts.len() == 2 {
            let hour = parts[0].parse::<u8>().ok();
            let minute = parts[1].parse::<u8>().ok();
            if let (Some(hour), Some(minute)) = (hour, minute) {
                let local_offset = UtcOffset::from_hms(8, 0, 0).expect("valid timezone");
                let date = now.to_offset(local_offset).date();
                if let Ok(target) = date.with_hms(hour, minute, 0) {
                    let target_epoch = target.assume_offset(local_offset).unix_timestamp();
                    return now_epoch >= target_epoch && (last < target_epoch);
                }
            }
        }
    }
    if let Some(expression) = schedule.get("expression").and_then(Value::as_str) {
        let local = now.to_offset(UtcOffset::from_hms(8, 0, 0).expect("valid timezone"));
        let minute_epoch = local.replace_second(0).unwrap_or(local).unix_timestamp();
        return minute_epoch > last && cron_matches(expression, local);
    }
    false
}

fn cron_field_matches(field: &str, value: u8, min: u8, max: u8) -> bool {
    field.split(',').any(|part| {
        let part = part.trim();
        if part == "*" {
            return true;
        }
        if let Some(step) = part
            .strip_prefix("*/")
            .and_then(|value| value.parse::<u8>().ok())
        {
            return step > 0 && value >= min && value <= max && (value - min) % step == 0;
        }
        if let Some((start, end)) = part.split_once('-') {
            let start = start.parse::<u8>().ok();
            let end = end.parse::<u8>().ok();
            return start
                .zip(end)
                .is_some_and(|(start, end)| value >= start && value <= end);
        }
        part.parse::<u8>().ok() == Some(value)
    })
}

fn cron_matches(expression: &str, now: OffsetDateTime) -> bool {
    let parts: Vec<_> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return false;
    }
    let weekday = now.weekday().number_from_monday();
    cron_field_matches(parts[0], now.minute(), 0, 59)
        && cron_field_matches(parts[1], now.hour(), 0, 23)
        && cron_field_matches(parts[2], now.day(), 1, 31)
        && cron_field_matches(parts[3], now.month() as u8, 1, 12)
        && cron_field_matches(parts[4], weekday, 1, 7)
}

fn normalize_legacy_boundaries(flow: &Value) -> Value {
    let mut result = flow.clone();
    let Some(object) = result.as_object_mut() else {
        return result;
    };
    let mut nodes = object
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut edges = object
        .get("edges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut start_id = nodes.iter().find_map(|node| {
        (node.pointer("/data/kind").and_then(Value::as_str) == Some("start"))
            .then(|| node.get("id").and_then(Value::as_str))
            .flatten()
            .map(str::to_owned)
    });
    let mut end_id = nodes.iter().find_map(|node| {
        (node.pointer("/data/kind").and_then(Value::as_str) == Some("end"))
            .then(|| node.get("id").and_then(Value::as_str))
            .flatten()
            .map(str::to_owned)
    });

    let executable_ids: Vec<String> = nodes
        .iter()
        .filter(|node| {
            !matches!(
                node.pointer("/data/kind").and_then(Value::as_str),
                Some("comment" | "start" | "end")
            )
        })
        .filter_map(|node| node.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let first_position = nodes
        .iter()
        .find(|node| {
            executable_ids
                .iter()
                .any(|id| node.get("id").and_then(Value::as_str) == Some(id))
        })
        .and_then(|node| node.get("position"))
        .cloned()
        .unwrap_or_else(|| json!({"x": 90, "y": 190}));

    if start_id.is_none() {
        let id = format!("legacy-start-{}", uuid::Uuid::new_v4());
        let mut position = first_position.clone();
        if let Some(value) = position
            .as_object_mut()
            .and_then(|position| position.get_mut("x"))
        {
            if let Some(x) = value.as_f64() {
                *value = json!(x - 280.0);
            }
        }
        nodes.push(json!({
            "id": id,
            "type": "workflow",
            "position": position,
            "data": {
                "kind": "start",
                "label": "开始",
                "summary": "流程入口",
                "config": {}
            }
        }));
        start_id = Some(id);
    }
    if end_id.is_none() {
        let id = format!("legacy-end-{}", uuid::Uuid::new_v4());
        let mut position = first_position;
        if let Some(value) = position
            .as_object_mut()
            .and_then(|position| position.get_mut("x"))
        {
            if let Some(x) = value.as_f64() {
                *value = json!(x + 840.0);
            }
        }
        nodes.push(json!({
            "id": id,
            "type": "workflow",
            "position": position,
            "data": {
                "kind": "end",
                "label": "结束",
                "summary": "流程出口",
                "config": {}
            }
        }));
        end_id = Some(id);
    }

    let incoming: std::collections::HashSet<String> = edges
        .iter()
        .filter_map(|edge| {
            edge.get("target")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect();
    let outgoing: std::collections::HashSet<String> = edges
        .iter()
        .filter_map(|edge| {
            edge.get("source")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect();
    let roots: Vec<String> = executable_ids
        .iter()
        .filter(|id| !incoming.contains(*id))
        .cloned()
        .collect();
    let sinks: Vec<String> = executable_ids
        .iter()
        .filter(|id| !outgoing.contains(*id))
        .cloned()
        .collect();
    let mut add_edge = |source: &str, target: &str| {
        if source != target
            && !edges.iter().any(|edge| {
                edge.get("source").and_then(Value::as_str) == Some(source)
                    && edge.get("target").and_then(Value::as_str) == Some(target)
            })
        {
            edges.push(json!({
                "id": format!("edge-{source}-{target}"),
                "source": source,
                "target": target
            }));
        }
    };
    if let Some(start) = start_id.as_deref() {
        if roots.is_empty() {
            if let Some(end) = end_id.as_deref() {
                add_edge(start, end);
            }
        } else {
            for root in &roots {
                add_edge(start, root);
            }
        }
    }
    if let Some(end) = end_id.as_deref() {
        for sink in &sinks {
            add_edge(sink, end);
        }
    }
    object.insert("nodes".into(), Value::Array(nodes));
    object.insert("edges".into(), Value::Array(edges));
    result
}

fn active_flow(flow: &Value) -> CommandResult<Value> {
    let flow = normalize_legacy_boundaries(flow);
    let nodes = flow
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let edges = flow
        .get("edges")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let start = nodes
        .iter()
        .find(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("start"))
        .and_then(|node| node.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let end = nodes
        .iter()
        .find(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("end"))
        .and_then(|node| node.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let (Some(start), Some(end)) = (start, end) else {
        return Err(crate::error::TransportError::validation(
            "collector_flow_boundary_required",
            "流程必须包含开始和结束节点",
        ));
    };
    let mut next = std::collections::HashMap::<String, Vec<String>>::new();
    for edge in &edges {
        if let (Some(source), Some(target)) = (
            edge.get("source").and_then(Value::as_str),
            edge.get("target").and_then(Value::as_str),
        ) {
            next.entry(source.to_string())
                .or_default()
                .push(target.to_string());
        }
    }
    let mut active = std::collections::HashSet::new();
    let mut queue = vec![start.clone()];
    while let Some(id) = queue.pop() {
        if !active.insert(id.clone()) {
            continue;
        }
        if let Some(targets) = next.get(&id) {
            queue.extend(targets.iter().cloned());
        }
    }
    if !active.contains(&end) {
        return Err(crate::error::TransportError::validation(
            "collector_flow_not_connected",
            "流程必须从开始节点执行到结束节点",
        ));
    }
    let mut result = flow.clone();
    if let Some(object) = result.as_object_mut() {
        object.insert(
            "nodes".into(),
            Value::Array(
                nodes
                    .into_iter()
                    .filter(|node| {
                        node.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| active.contains(id))
                    })
                    .collect(),
            ),
        );
        object.insert(
            "edges".into(),
            Value::Array(
                edges
                    .into_iter()
                    .filter(|edge| {
                        edge.get("source")
                            .and_then(Value::as_str)
                            .is_some_and(|id| active.contains(id))
                            && edge
                                .get("target")
                                .and_then(Value::as_str)
                                .is_some_and(|id| active.contains(id))
                    })
                    .collect(),
            ),
        );
    }
    Ok(result)
}

fn payload(response: ApiResponse) -> CommandResult<Value> {
    response.data.get("data").cloned().ok_or_else(|| {
        crate::error::TransportError::server(
            500,
            "invalid_response",
            "服务端返回格式无效",
            response.request_id,
        )
    })
}

async fn api_request_collector(
    state: &AppState,
    method: &str,
    path: String,
    body: Option<Value>,
    idempotency_key: Option<String>,
) -> CommandResult<Value> {
    payload(
        state
            .api_request(ApiRequestInput {
                method: method.into(),
                path,
                query: Default::default(),
                headers: Default::default(),
                body,
                timeout_ms: Some(15 * 60 * 1000),
                idempotency_key,
            })
            .await?,
    )
}

#[tauri::command]
pub async fn collector_job_list(
    window: Webview,
    state: tauri::State<'_, AppState>,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    api_request_collector(&state, "GET", "/api/v1/collector/jobs".into(), None, None).await
}

#[tauri::command]
pub async fn collector_job_save(
    window: Webview,
    state: tauri::State<'_, AppState>,
    input: CollectorJobInput,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let id = input
        .id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let path = format!("/api/v1/collector/jobs/{}", id);
    api_request_collector(
        &state,
        "PUT",
        path,
        Some(serde_json::to_value(input).map_err(|e| {
            crate::error::TransportError::validation("invalid_collector_job", e.to_string())
        })?),
        Some(uuid::Uuid::new_v4().to_string()),
    )
    .await
}

#[tauri::command]
pub async fn collector_job_delete(
    window: Webview,
    state: tauri::State<'_, AppState>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let id = request
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    api_request_collector(
        &state,
        "DELETE",
        format!("/api/v1/collector/jobs/{}", id),
        None,
        Some(uuid::Uuid::new_v4().to_string()),
    )
    .await
}

fn flow_value(flow: &Value, key: &str) -> Option<Value> {
    flow.get("nodes")?.as_array()?.iter().find_map(|node| {
        let data = node.get("data")?;
        let kind = data.get("kind").and_then(Value::as_str)?;
        if kind != "source" {
            return None;
        }
        data.get("config")
            .and_then(|config| config.get(key))
            .cloned()
    })
}

fn flow_kind_value(flow: &Value, kind: &str, key: &str) -> Option<Value> {
    flow.get("nodes")?.as_array()?.iter().find_map(|node| {
        let data = node.get("data")?;
        if data.get("kind").and_then(Value::as_str) != Some(kind) {
            return None;
        }
        data.get("config")
            .and_then(|config| config.get(key))
            .cloned()
    })
}

fn python_inputs(flow: &Value, job_id: &str) -> Value {
    let Some(raw) = flow_kind_value(flow, "python", "inputs") else {
        return json!({});
    };
    if raw.is_object() {
        return raw;
    }
    let Some(items) = raw.as_array() else {
        return json!({});
    };
    let mut inputs = serde_json::Map::new();
    for item in items {
        let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        else {
            continue;
        };
        let source = item
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let value = source
            .strip_prefix("{{")
            .and_then(|value| value.strip_suffix("}}"))
            .map(str::trim)
            .filter(|value| *value == "taskid")
            .map(|_| Value::String(job_id.to_string()))
            .or_else(|| serde_json::from_str(source).ok())
            .unwrap_or_else(|| Value::String(source.to_string()));
        inputs.insert(name.to_string(), value);
    }
    Value::Object(inputs)
}

fn flow_write_target(flow: &Value) -> Option<(String, String)> {
    let target = flow.get("target");
    if let (Some(dataset), Some(table)) = (
        target?.get("datasetId")?.as_str(),
        target?.get("table")?.as_str(),
    ) {
        return Some((dataset.to_string(), table.to_string()));
    }
    flow.get("nodes")?.as_array()?.iter().find_map(|node| {
        let data = node.get("data")?;
        if data.get("kind").and_then(Value::as_str) != Some("write") {
            return None;
        }
        let config = data.get("config")?;
        Some((
            config.get("datasetId")?.as_str()?.to_string(),
            config.get("table")?.as_str()?.to_string(),
        ))
    })
}

fn shift_months(date: Date, offset: i32) -> Date {
    let month_index = date.year() * 12 + (date.month() as i32 - 1) + offset;
    let year = month_index.div_euclid(12);
    let month = (month_index.rem_euclid(12) + 1) as u8;
    let month = Month::try_from(month).expect("valid month");
    let next = if month == Month::December {
        Date::from_calendar_date(year + 1, Month::January, 1).expect("valid date")
    } else {
        Date::from_calendar_date(
            year,
            Month::try_from(month as u8 + 1).expect("valid month"),
            1,
        )
        .expect("valid date")
    };
    let last_day = (next - time::Duration::days(1)).day();
    Date::from_calendar_date(year, month, date.day().min(last_day)).expect("valid shifted date")
}

fn month_start(date: Date) -> Date {
    Date::from_calendar_date(date.year(), date.month(), 1).expect("valid month start")
}
fn month_end(date: Date) -> Date {
    shift_months(month_start(date), 1) - time::Duration::days(1)
}
fn date_iso(value: Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        value.year(),
        value.month() as u8,
        value.day()
    )
}
fn date_compact(value: Date) -> String {
    format!(
        "{:04}{:02}{:02}",
        value.year(),
        value.month() as u8,
        value.day()
    )
}
fn date_month(value: Date) -> String {
    format!("{:04}{:02}", value.year(), value.month() as u8)
}
fn date_year(value: Date) -> String {
    format!("{:04}", value.year())
}
fn put_date(values: &mut std::collections::BTreeMap<String, String>, value: String, names: &str) {
    for name in names.split_whitespace() {
        values.insert(name.to_string(), value.clone());
    }
}

fn taskid_comment(sql: &str) -> CommandResult<Option<String>> {
    let bytes = sql.as_bytes();
    let mut index = 0usize;
    let mut result = None;
    while index < bytes.len() {
        if matches!(bytes[index], b'\'' | b'"' | b'`') {
            let quote = bytes[index];
            index += 1;
            while index < bytes.len() {
                if bytes[index] == quote {
                    index += 1;
                    if index < bytes.len() && bytes[index] == quote {
                        index += 1;
                        continue;
                    }
                    break;
                }
                index += 1;
            }
            continue;
        }
        let comment = if bytes[index..].starts_with(b"--") {
            index += 2;
            let start = index;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            Some(&sql[start..index])
        } else if bytes[index..].starts_with(b"/*") {
            index += 2;
            let start = index;
            let Some(end) = sql[index..].find("*/") else {
                return Err(TransportError::validation(
                    "collector_sql_comment_invalid",
                    "SQL 注释未闭合",
                ));
            };
            index += end + 2;
            Some(&sql[start..index - 2])
        } else {
            index += 1;
            None
        };
        let Some(comment) = comment.map(str::trim) else {
            continue;
        };
        let Some(value) = comment
            .strip_prefix("@taskid")
            .or_else(|| comment.strip_prefix("@TASKID"))
        else {
            continue;
        };
        let Some(value) = value.trim().strip_prefix('=') else {
            return Err(TransportError::validation(
                "collector_taskid_comment_invalid",
                "日期注释格式应为 @taskid=YYYYMMDD",
            ));
        };
        if result.is_some() {
            return Err(TransportError::validation(
                "collector_taskid_comment_duplicate",
                "一条 SQL 只能指定一个 @taskid 日期注释",
            ));
        }
        result = Some(value.trim().to_string());
    }
    Ok(result)
}

fn expand_dates(sql: &str, selected: Option<&str>) -> CommandResult<String> {
    let selected = taskid_comment(sql)?.or_else(|| selected.map(str::to_string));
    let date = selected
        .as_deref()
        .and_then(|value| {
            let normalized = value.trim().replace('/', "-");
            let parts: Vec<_> = normalized.split('-').collect();
            if parts.len() == 1 && normalized.len() == 8 {
                let year: i32 = normalized[0..4].parse().ok()?;
                let month: u8 = normalized[4..6].parse().ok()?;
                let day: u8 = normalized[6..8].parse().ok()?;
                Date::from_calendar_date(year, Month::try_from(month).ok()?, day).ok()
            } else if parts.len() == 3 {
                let year: i32 = parts[0].parse().ok()?;
                let month: u8 = parts[1].parse().ok()?;
                let day: u8 = parts[2].parse().ok()?;
                Date::from_calendar_date(year, Month::try_from(month).ok()?, day).ok()
            } else {
                None
            }
        })
        .unwrap_or_else(|| OffsetDateTime::now_utc().date());
    let start = month_start(date);
    let end = month_end(date);
    let yesterday = date - time::Duration::days(1);
    let tomorrow = date + time::Duration::days(1);
    let last_year = shift_months(date, -12);
    let quarter = Date::from_calendar_date(
        date.year(),
        Month::try_from(((date.month() as u8 - 1) / 3) * 3 + 1).expect("valid quarter"),
        1,
    )
    .expect("valid quarter");
    let previous_quarter_end = quarter - time::Duration::days(1);
    let monday =
        date - time::Duration::days(((date.weekday().number_from_monday() + 6) % 7) as i64);
    let first_thursday =
        Date::from_calendar_date(monday.year(), Month::January, 4).expect("valid week anchor");
    let first_monday = first_thursday
        - time::Duration::days(((first_thursday.weekday().number_from_monday() + 6) % 7) as i64);
    let week_number = ((monday - first_monday).whole_days() / 7 + 1).to_string();
    let mut values = std::collections::BTreeMap::new();
    put_date(&mut values, date_compact(date), "taskid");
    put_date(&mut values, date_iso(date), "taskdate");
    put_date(&mut values, date_month(date), "taskidyyyymm month_id");
    put_date(
        &mut values,
        date_iso(date)[..7].to_string(),
        "taskid_yyyymm",
    );
    put_date(&mut values, date_year(date), "yyyy");
    put_date(&mut values, format!("{:02}", date.month() as u8), "mm");
    put_date(&mut values, format!("{:02}", date.day()), "dd");
    put_date(&mut values, end.day().to_string(), "days");
    put_date(&mut values, week_number, "weeks");
    put_date(&mut values, date_iso(monday), "Monday");
    put_date(&mut values, "DWD".into(), "dwd");
    put_date(&mut values, "/d2_data1/aiapp/wqs/log".into(), "logpath");
    put_date(&mut values, String::new(), "hh");
    put_date(&mut values, date_iso(start), "d_taskid");
    put_date(&mut values, date_compact(start), "dtaskid");
    put_date(&mut values, date_iso(end), "taskid_endday");
    put_date(&mut values, date_compact(end), "ldtaskid");
    let next_month = shift_months(start, 1);
    put_date(&mut values, date_iso(next_month), "aftermonth_beginday");
    put_date(&mut values, date_compact(next_month), "aftermonthbeginday");
    put_date(&mut values, date_month(next_month), "aftermonthyyyymm");
    for i in 1..=12 {
        let last = shift_months(start, -(i - 1)) - time::Duration::days(1);
        let prefix = if i == 1 {
            "lastmonth".to_string()
        } else {
            format!("last{}month", i)
        };
        put_date(&mut values, date_iso(last), &format!("{}_endday", prefix));
        put_date(
            &mut values,
            date_compact(last),
            &format!("{}endday", prefix),
        );
    }
    put_date(&mut values, date_compact(yesterday), "pdtaskid preday");
    put_date(&mut values, date_iso(yesterday), "pd_taskid");
    put_date(&mut values, date_month(yesterday), "pdyyyymm");
    put_date(&mut values, date_year(yesterday), "pdyyyy");
    for i in 2..=8 {
        let d = date - time::Duration::days(i);
        put_date(&mut values, date_compact(d), &format!("p{}dtaskid", i));
        if i == 2 || (4..=6).contains(&i) {
            put_date(&mut values, date_iso(d), &format!("p{}d_taskid", i));
        }
    }
    put_date(
        &mut values,
        date_month(date - time::Duration::days(2)),
        "p2dyyyymm",
    );
    put_date(
        &mut values,
        date_compact(date - time::Duration::days(30)),
        "p30d_taskid",
    );
    put_date(&mut values, date_compact(tomorrow), "ntaskday today");
    put_date(&mut values, date_iso(tomorrow), "curday");
    let prev_month_day = shift_months(date, -1);
    put_date(
        &mut values,
        date_compact(prev_month_day),
        "mtaskday permrateday",
    );
    put_date(&mut values, date_iso(prev_month_day), "m_taskday");
    put_date(
        &mut values,
        date_iso(prev_month_day)[..7].to_string(),
        "p_taskid",
    );
    put_date(
        &mut values,
        format!("{:02}", prev_month_day.month() as u8),
        "pmm",
    );
    put_date(
        &mut values,
        date_year(start - time::Duration::days(1)),
        "lastmonth_year",
    );
    for i in 1..=4 {
        put_date(
            &mut values,
            date_month(shift_months(date, -i)),
            &format!("{}taskid", "p".repeat(i as usize)),
        );
    }
    for i in [2, 3] {
        put_date(
            &mut values,
            date_iso(shift_months(start, -i)),
            &format!("last{}month_beginday", i),
        );
    }
    for i in [2, 3, 6] {
        put_date(
            &mut values,
            date_year(shift_months(date, -i)),
            &format!("first{}month_year", i),
        );
    }
    put_date(&mut values, date_iso(shift_months(date, -2)), "p2m_taskid");
    put_date(
        &mut values,
        date_compact(shift_months(date, -2)),
        "p2m_taskid_day",
    );
    put_date(
        &mut values,
        date_iso(shift_months(date, -3)),
        "last3month_taskid",
    );
    put_date(
        &mut values,
        date_month(shift_months(date, -5)),
        "last5month",
    );
    put_date(
        &mut values,
        date_iso(shift_months(date, -6)),
        "last6month_taskid first6month_day",
    );
    put_date(
        &mut values,
        date_compact(shift_months(date, -6)),
        "p6month_day",
    );
    put_date(&mut values, date_month(shift_months(date, 3)), "nnntaskid");
    put_date(
        &mut values,
        date_iso(shift_months(date, 6)),
        "last6month_day",
    );
    put_date(
        &mut values,
        date_compact(shift_months(date, 6)),
        "last6monthday",
    );
    put_date(
        &mut values,
        date_compact(last_year),
        "lytaskday ytask_day predrateday",
    );
    put_date(&mut values, date_iso(last_year), "lytask_day ly_taskday");
    put_date(&mut values, date_month(last_year), "ytask_mon lytaskid");
    put_date(
        &mut values,
        date_iso(last_year)[..7].to_string(),
        "ly_taskmonth",
    );
    put_date(&mut values, date_year(last_year), "pyyyy");
    put_date(
        &mut values,
        date_month(shift_months(date, -24)),
        "l2ytaskday",
    );
    put_date(
        &mut values,
        date_iso(shift_months(yesterday, -12)),
        "ply_taskday",
    );
    put_date(
        &mut values,
        date_month(shift_months(yesterday, -12)),
        "plytaskid",
    );
    put_date(
        &mut values,
        date_compact(shift_months(tomorrow, -1)),
        "premonthday",
    );
    put_date(
        &mut values,
        date_compact(shift_months(tomorrow, -12)),
        "preyearday",
    );
    put_date(&mut values, date_iso(quarter), "q_taskid");
    put_date(&mut values, date_month(quarter), "q_taskidyyyymm");
    put_date(
        &mut values,
        (((date.month() as u8 - 1) / 3) + 1).to_string(),
        "quarter_num",
    );
    put_date(
        &mut values,
        date_iso(shift_months(quarter, 3) - time::Duration::days(1)),
        "q_lastdate",
    );
    put_date(
        &mut values,
        date_iso(shift_months(quarter, 3)),
        "xjd_firstday",
    );
    put_date(&mut values, date_iso(previous_quarter_end), "lq_lastdate");
    put_date(
        &mut values,
        date_month(previous_quarter_end),
        "lq_lastdate_ym",
    );
    put_date(
        &mut values,
        date_year(previous_quarter_end),
        "lq_lastdate_y",
    );
    let mut output = sql.to_string();
    for (name, value) in values {
        output = output.replace(&format!("${{{name}}}"), &value);
    }
    if output.contains("${") {
        return Err(TransportError::validation(
            "collector_date_variable_unknown",
            "SQL 包含未定义的日期变量",
        ));
    }
    Ok(output)
}

async fn run_dacp_sql(
    manager: &DacpManager,
    state: &AppState,
    flow: &Value,
) -> CommandResult<Value> {
    let credential = manager.load_credential(state).await?;
    let raw_sql = flow_value(flow, "sql")
        .and_then(|value| value.as_str().map(str::to_string))
        .ok_or_else(|| {
            TransportError::validation("collector_sql_required", "数据源节点缺少 SQL")
        })?;
    let selected_date = flow_value(flow, "date")
        .and_then(|value| value.as_str().map(str::to_string))
        .or_else(|| {
            let variable = flow_value(flow, "dateVariable")
                .and_then(|value| value.as_str().map(str::to_string))?;
            let today = OffsetDateTime::now_utc().date();
            let offset = match variable.as_str() {
                "pdtaskid" | "preday" | "pd_taskid" | "pdyyyymm" => 1,
                "p2dtaskid" => 2,
                "p30d_task_id" => 30,
                _ => 0,
            };
            let date = today - time::Duration::days(offset);
            Some(format!(
                "{:04}-{:02}-{:02}",
                date.year(),
                date.month() as u8,
                date.day()
            ))
        });
    let sql = expand_dates(&raw_sql, selected_date.as_deref())?;
    let ds_name = flow_value(flow, "dsName")
        .and_then(|value| value.as_str().map(str::to_string))
        .ok_or_else(|| {
            TransportError::validation("collector_dacp_source_required", "数据源节点缺少 dsName")
        })?;
    let ds_schema = flow_value(flow, "dsSchema")
        .and_then(|value| value.as_str().map(str::to_string))
        .ok_or_else(|| {
            TransportError::validation("collector_dacp_schema_required", "数据源节点缺少 dsSchema")
        })?;
    let limit = flow_value(flow, "limit")
        .and_then(|value| value.as_u64())
        .or_else(|| {
            flow_kind_value(flow, "incremental", "pageSize").and_then(|value| value.as_u64())
        })
        .unwrap_or(1000)
        .clamp(1, 10000);
    let env = flow_value(flow, "env")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "prod".to_string());
    let run_env = flow_value(flow, "runEnv")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "METADBS".to_string());
    let team_name = flow_value(flow, "teamName")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();
    let queue_name = flow_value(flow, "queueName")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();
    let body = json!({"dsName": ds_name, "dsSchema": ds_schema, "env": env, "runEnv": run_env, "queueName": queue_name, "teamName": team_name, "runSql": sql, "limit": limit, "reqKey": uuid::Uuid::new_v4().to_string(), "dimcode": "", "isExplain": false, "hasRemote": "false"});
    // DACP is an internal endpoint. The desktop environment may expose a
    // loopback HTTP proxy for browser traffic, but that proxy cannot reach
    // this internal address reliably. Keep the DACP request direct so the
    // same service instance used by the browser is reachable from the client.
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(TransportError::from_reqwest)?;
    let response = client
        .post(DACP_SQL_URL)
        .header("Cookie", format!("JSESSIONID={}", credential.as_str()))
        .header("Content-Type", "application/json;charset=UTF-8")
        .header("X-Requested-With", "XMLHttpRequest")
        .header(
            "Referer",
            "http://135.10.141.31:9000/dacp/dataquery/data_query",
        )
        .header("Accept", "application/json, text/plain, */*")
        .json(&body)
        .timeout(std::time::Duration::from_secs(90))
        .send()
        .await
        .map_err(TransportError::from_reqwest)?;
    let value: Value = response
        .json()
        .await
        .map_err(TransportError::from_reqwest)?;
    if !value
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| {
            value
                .pointer("/data/success")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
    {
        let message = value
            .get("msg")
            .and_then(Value::as_str)
            .or_else(|| value.pointer("/data/msg").and_then(Value::as_str))
            .unwrap_or("DACP SQL 执行失败");
        return Err(TransportError::server(
            502,
            "dacp_query_failed",
            message,
            None,
        ));
    }
    let results = value
        .get("results")
        .or_else(|| value.pointer("/data/results"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let first = results.first().cloned().unwrap_or_else(|| json!({}));
    Ok(parse_dacp_result(&first, sql))
}

fn parse_dacp_result(first: &Value, sql: String) -> Value {
    let columns = first
        .get("titles")
        .or_else(|| first.get("columns"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let rows = first
        .get("datas")
        .or_else(|| first.get("rows"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut names: Vec<String> = columns
        .iter()
        .map(|value| value.as_str().unwrap_or("column").to_string())
        .collect();
    let mapped: Vec<Value> = rows
        .iter()
        .filter_map(|row| {
            if let Some(object) = row.as_object() {
                if names.is_empty() {
                    names = object.keys().cloned().collect();
                }
                return Some(Value::Object(object.clone()));
            }
            row.as_array().map(|cells| {
                let mut object = serde_json::Map::new();
                for (index, name) in names.iter().enumerate() {
                    object.insert(
                        name.clone(),
                        cells.get(index).cloned().unwrap_or(Value::Null),
                    );
                }
                Value::Object(object)
            })
        })
        .collect();
    json!({"columns": names, "rows": mapped, "sql": sql})
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let (mut p, mut v, mut star, mut mark) = (0usize, 0usize, None, 0usize);
    let pattern = pattern.as_bytes();
    let value = value.as_bytes();
    while v < value.len() {
        if p < pattern.len() && (pattern[p] == value[v] || pattern[p] == b'?') {
            p += 1;
            v += 1;
        } else if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            mark = v;
            p += 1;
        } else if let Some(index) = star {
            p = index + 1;
            mark += 1;
            v = mark;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

fn parse_file_rows(path: &std::path::Path) -> CommandResult<Vec<Value>> {
    let text = fs::read_to_string(path).map_err(|error| {
        TransportError::validation(
            "collector_file_read_failed",
            format!("无法读取文件: {error}"),
        )
    })?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.eq_ignore_ascii_case("json"))
        .unwrap_or(false)
    {
        let value: Value = serde_json::from_str(trimmed).map_err(|error| {
            TransportError::validation(
                "collector_file_json_invalid",
                format!("JSON 文件无效: {error}"),
            )
        })?;
        return Ok(match value {
            Value::Array(rows) => rows,
            Value::Object(_) => vec![value],
            _ => Vec::new(),
        });
    }
    let mut lines = trimmed.lines();
    let headers: Vec<String> = lines
        .next()
        .unwrap_or_default()
        .split(',')
        .map(|value| value.trim().trim_matches('"').to_string())
        .collect();
    if headers.is_empty() || headers.iter().all(String::is_empty) {
        return Ok(Vec::new());
    }
    Ok(lines
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let cells: Vec<String> = line
                .split(',')
                .map(|value| value.trim().trim_matches('"').to_string())
                .collect();
            let mut row = serde_json::Map::new();
            for (index, name) in headers.iter().enumerate() {
                row.insert(
                    name.clone(),
                    Value::String(cells.get(index).cloned().unwrap_or_default()),
                );
            }
            Value::Object(row)
        })
        .collect())
}

fn run_folder_source(flow: &Value) -> CommandResult<Value> {
    let node = flow
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("folder"))
        })
        .ok_or_else(|| {
            TransportError::validation("collector_folder_required", "文件夹匹配节点不存在")
        })?;
    let config = node.pointer("/data/config").unwrap_or(&Value::Null);
    let directory = config
        .get("directory")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            TransportError::validation("collector_folder_path_required", "文件夹匹配需要填写目录")
        })?;
    let pattern = config
        .get("pattern")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("*.csv");
    let mut rows = Vec::new();
    let mut columns = Vec::new();
    for entry in fs::read_dir(directory).map_err(|error| {
        TransportError::validation(
            "collector_folder_read_failed",
            format!("无法读取目录: {error}"),
        )
    })? {
        let path = entry
            .map_err(|error| {
                TransportError::validation("collector_folder_read_failed", error.to_string())
            })?
            .path();
        if !path.is_file()
            || !wildcard_match(
                pattern,
                path.file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default(),
            )
        {
            continue;
        }
        let file_rows = parse_file_rows(&path)?;
        if columns.is_empty() {
            columns = file_rows
                .first()
                .and_then(Value::as_object)
                .map(|row| row.keys().cloned().collect())
                .unwrap_or_default();
        }
        rows.extend(file_rows);
    }
    Ok(json!({"columns": columns, "rows": rows}))
}

fn apply_condition(flow: &Value, rows: Vec<Value>) -> Vec<Value> {
    let Some(node) = flow
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes.iter().find(|node| {
                node.pointer("/data/kind").and_then(Value::as_str) == Some("condition")
            })
        })
    else {
        return rows;
    };
    let config = node.pointer("/data/config").unwrap_or(&Value::Null);
    let field = config
        .get("field")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let op = config.get("op").and_then(Value::as_str).unwrap_or("exists");
    let expected = config.get("value").cloned().unwrap_or(Value::Null);
    if field.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|row| {
            let actual = row.get(field).unwrap_or(&Value::Null);
            match op {
                "eq" => actual == &expected,
                "neq" => actual != &expected,
                "contains" => actual
                    .as_str()
                    .zip(expected.as_str())
                    .map(|(a, b)| a.contains(b))
                    .unwrap_or(false),
                "gt" => actual
                    .as_f64()
                    .zip(expected.as_f64())
                    .map(|(a, b)| a > b)
                    .unwrap_or(false),
                "gte" => actual
                    .as_f64()
                    .zip(expected.as_f64())
                    .map(|(a, b)| a >= b)
                    .unwrap_or(false),
                "lt" => actual
                    .as_f64()
                    .zip(expected.as_f64())
                    .map(|(a, b)| a < b)
                    .unwrap_or(false),
                "lte" => actual
                    .as_f64()
                    .zip(expected.as_f64())
                    .map(|(a, b)| a <= b)
                    .unwrap_or(false),
                _ => !actual.is_null(),
            }
        })
        .collect()
}

fn apply_mapping(flow: &Value, rows: Vec<Value>) -> CommandResult<Vec<Value>> {
    let Some(node) = flow
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("mapping"))
        })
    else {
        return Ok(rows);
    };
    let raw = node
        .pointer("/data/config/rules")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return Ok(rows);
    }
    let rules: std::collections::BTreeMap<String, String> =
        serde_json::from_str(raw).map_err(|error| {
            TransportError::validation(
                "collector_mapping_invalid",
                format!("字段映射 JSON 无效: {error}"),
            )
        })?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let Some(input) = row.as_object() else {
                return row;
            };
            let mut output = serde_json::Map::new();
            for (key, value) in input {
                output.insert(
                    rules.get(key).cloned().unwrap_or_else(|| key.clone()),
                    value.clone(),
                );
            }
            Value::Object(output)
        })
        .collect())
}

fn apply_dedupe(flow: &Value, rows: Vec<Value>) -> Vec<Value> {
    let Some(node) = flow
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("dedupe"))
        })
    else {
        return rows;
    };
    let keys: Vec<String> = node
        .pointer("/data/config/keys")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect();
    if keys.is_empty() {
        return rows;
    }
    let mut seen = std::collections::HashSet::new();
    rows.into_iter()
        .filter(|row| {
            let marker = keys
                .iter()
                .map(|key| row.get(key).cloned().unwrap_or(Value::Null).to_string())
                .collect::<Vec<_>>()
                .join("\u{1f}");
            seen.insert(marker)
        })
        .collect()
}

async fn apply_transform(flow: &Value, rows: Vec<Value>) -> CommandResult<Vec<Value>> {
    let Some(node) = flow
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes.iter().find(|node| {
                node.pointer("/data/kind").and_then(Value::as_str) == Some("transform")
            })
        })
    else {
        return Ok(rows);
    };
    let script = node
        .pointer("/data/config/code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if script.is_empty() {
        return Ok(rows);
    }
    let runtime = node
        .pointer("/data/config/runtimeId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("python3.12.exe");
    let manifest = CollectorManifest {
        task_id: "transform".into(),
        run_id: uuid::Uuid::new_v4().to_string(),
        adapter: "python-transform".into(),
        target: "collector".into(),
        options: json!({"script": script, "inputRows": rows}),
    };
    let events = run_python(PathBuf::from(runtime), manifest)
        .await
        .map_err(|message| {
            TransportError::server(500, "collector_transform_failed", message, None)
        })?;
    let transformed: Vec<Value> = events
        .into_iter()
        .filter_map(|event| {
            if let CollectorEvent::RowBatch { rows, .. } = event {
                Some(rows)
            } else {
                None
            }
        })
        .flatten()
        .collect();
    if transformed.is_empty() {
        return Err(TransportError::validation(
            "collector_transform_empty",
            "清洗转换脚本没有输出 rowBatch",
        ));
    }
    Ok(transformed)
}

#[tauri::command]
pub async fn collector_preview(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let flow = request.get("flow").cloned().unwrap_or_else(|| json!({}));
    if flow
        .get("nodes")
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .any(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("folder"))
        })
        .unwrap_or(false)
    {
        run_folder_source(&flow)
    } else {
        run_dacp_sql(&manager, &state, &flow).await
    }
}

#[tauri::command]
pub async fn collector_runtime_list(window: Webview) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let mut items = Vec::new();
    for candidate in [
        "python",
        "python.exe",
        "python3",
        "python3.exe",
        "python3.12",
        "python3.12.exe",
        "py",
        "py.exe",
    ] {
        if let Ok(runtime) = check_python(PathBuf::from(candidate)).await {
            items.push(json!({"id": candidate, "path": runtime.path, "version": runtime.version, "valid": true}));
        }
    }
    Ok(json!({"items": items}))
}

#[tauri::command]
pub async fn collector_runtime_verify(window: Webview, request: Value) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let path = request.get("id").and_then(Value::as_str).ok_or_else(|| {
        crate::error::TransportError::validation("invalid_python_path", "Python 路径不能为空")
    })?;
    let checked = check_python(PathBuf::from(path)).await.map_err(|message| {
        crate::error::TransportError::validation("python_unavailable", message)
    })?;
    Ok(serde_json::to_value(checked).unwrap_or_else(|_| json!({"valid": false})))
}

async fn run_job(state: &AppState, manager: &DacpManager, job_id: &str) -> CommandResult<Value> {
    let jobs =
        api_request_collector(&state, "GET", "/api/v1/collector/jobs".into(), None, None).await?;
    let flow = jobs
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(job_id))
        })
        .and_then(|item| item.get("flow"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let flow = active_flow(&flow)?;
    let adapter = flow_value(&flow, "adapter")
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "dacp-sql".to_string());
    let result = if flow
        .get("nodes")
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .any(|node| node.pointer("/data/kind").and_then(Value::as_str) == Some("folder"))
        })
        .unwrap_or(false)
        || adapter.eq_ignore_ascii_case("folder")
    {
        run_folder_source(&flow)?
    } else if adapter.eq_ignore_ascii_case("python") {
        let configured_runtime = manager
            .scope(state)
            .await
            .ok()
            .and_then(|scope| Storage::new(scope).ok())
            .and_then(|storage| {
                storage
                    .load_app_secret("python-settings.enc", b"rightdata/python-settings/v1")
                    .ok()
                    .flatten()
            })
            .and_then(|value| serde_json::from_str::<Value>(value.as_str()).ok())
            .and_then(|value| {
                value
                    .get("defaultPath")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        let runtime = flow_kind_value(&flow, "python", "runtimeId")
            .and_then(|value| value.as_str().map(str::to_string))
            .filter(|value| !value.trim().is_empty())
            .or(configured_runtime)
            .unwrap_or_else(|| "python3.12.exe".to_string());
        let script = flow_kind_value(&flow, "python", "script")
            .and_then(|value| value.as_str().map(str::to_string))
            .ok_or_else(|| {
                TransportError::validation("collector_python_required", "Python 节点缺少脚本")
            })?;
        let inputs = python_inputs(&flow, job_id);
        let manifest = CollectorManifest {
            task_id: job_id.to_string(),
            run_id: uuid::Uuid::new_v4().to_string(),
            adapter: "python".to_string(),
            target: "collector".to_string(),
            options: json!({"script": script, "inputs": inputs}),
        };
        let events = run_python(PathBuf::from(runtime), manifest)
            .await
            .map_err(|message| {
                TransportError::server(500, "collector_python_failed", message, None)
            })?;
        let mut rows = Vec::new();
        for event in events {
            match event {
                CollectorEvent::RowBatch { rows: batch, .. } => rows.extend(batch),
                CollectorEvent::PythonResult { outputs } => {
                    if let Some(batch) = outputs.get("rows").and_then(Value::as_array) {
                        rows.extend(batch.iter().cloned());
                    } else if outputs.is_object() {
                        rows.push(outputs);
                    } else {
                        rows.push(json!({"result": outputs}));
                    }
                }
                _ => {}
            }
        }
        let columns: Vec<String> = rows
            .first()
            .and_then(Value::as_object)
            .map(|object| object.keys().cloned().collect())
            .unwrap_or_default();
        json!({"columns": columns, "rows": rows})
    } else {
        run_dacp_sql(&manager, &state, &flow).await?
    };
    let (dataset_id, table) = flow_write_target(&flow).ok_or_else(|| {
        TransportError::validation("collector_target_required", "请配置目标数据集和表")
    })?;
    let rows = apply_mapping(
        &flow,
        result
            .get("rows")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    )?;
    let rows = apply_transform(&flow, rows).await?;
    let rows = apply_condition(&flow, rows);
    let rows = apply_dedupe(&flow, rows);
    if rows.is_empty() {
        return Err(TransportError::validation(
            "collector_empty",
            "DACP SQL 没有返回数据",
        ));
    }
    let schema: Vec<Value> = result.get("columns").and_then(Value::as_array).unwrap_or(&Vec::new()).iter().map(|column| json!({"name": column.as_str().unwrap_or("column"), "dataType": "VARCHAR", "nullable": true})).collect();
    let run_id = uuid::Uuid::new_v4().to_string();
    let upload = api_request_collector(&state, "POST", "/api/v1/collections/uploads".into(), Some(json!({"datasetId": dataset_id, "table": table, "mode": flow.get("writeMode").and_then(Value::as_str).unwrap_or("append"), "schema": schema, "taskId": job_id, "runId": run_id})), Some(uuid::Uuid::new_v4().to_string())).await?;
    let upload_id = upload.get("id").and_then(Value::as_str).ok_or_else(|| {
        TransportError::server(
            500,
            "collector_upload_invalid",
            "采集上传批次返回无效",
            None,
        )
    })?;
    for chunk in rows.chunks(500) {
        api_request_collector(
            &state,
            "POST",
            format!("/api/v1/collections/uploads/{upload_id}/chunks"),
            Some(json!({"rows": chunk})),
            Some(uuid::Uuid::new_v4().to_string()),
        )
        .await?;
    }
    let committed = api_request_collector(
        &state,
        "POST",
        format!("/api/v1/collections/uploads/{upload_id}/commit"),
        Some(json!({})),
        Some(uuid::Uuid::new_v4().to_string()),
    )
    .await?;
    Ok(
        json!({"runId": run_id, "uploadId": upload_id, "state": committed.get("state").cloned().unwrap_or_else(|| json!("committed")), "rowCount": rows.len()}),
    )
}

#[tauri::command]
pub async fn collector_run_start(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let job_id = request
        .get("jobId")
        .and_then(Value::as_str)
        .ok_or_else(|| TransportError::validation("collector_job_required", "采集任务不能为空"))?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let started = OffsetDateTime::now_utc().unix_timestamp().to_string();
    let mut record = CollectorRunRecord {
        id: run_id.clone(),
        job_id: job_id.to_string(),
        state: "running".into(),
        rows: None,
        upload_state: None,
        error: None,
        started_at: started,
        finished_at: None,
    };
    if let Ok(mut values) = runs().lock() {
        values.push(record.clone());
    }
    match run_job(&state, &manager, job_id).await {
        Ok(result) => {
            record.state = "succeeded".into();
            record.rows = result
                .get("rowCount")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            record.upload_state = result
                .get("state")
                .and_then(Value::as_str)
                .map(str::to_string);
            record.finished_at = Some(OffsetDateTime::now_utc().unix_timestamp().to_string());
            let _ = api_request_collector(&state, "POST", "/api/v1/collector/runs/log".into(), Some(json!({"jobId": job_id, "runId": record.id.clone(), "state": "succeeded", "rowCount": record.rows.unwrap_or(0)})), Some(uuid::Uuid::new_v4().to_string())).await;
            if let Ok(mut values) = runs().lock() {
                if let Some(item) = values.iter_mut().find(|item| item.id == record.id) {
                    *item = record;
                }
            }
            Ok(result)
        }
        Err(error) => {
            let message = error.to_string();
            record.state = "failed".into();
            record.error = Some(message.clone());
            record.finished_at = Some(OffsetDateTime::now_utc().unix_timestamp().to_string());
            let _ = api_request_collector(&state, "POST", "/api/v1/collector/runs/log".into(), Some(json!({"jobId": job_id, "runId": record.id.clone(), "state": "failed", "rowCount": 0, "error": message})), Some(uuid::Uuid::new_v4().to_string())).await;
            if let Ok(mut values) = runs().lock() {
                if let Some(item) = values.iter_mut().find(|item| item.id == record.id) {
                    *item = record;
                }
            }
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn collector_run_pause(window: Webview, _request: Value) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn collector_run_list(
    window: Webview,
    _state: tauri::State<'_, AppState>,
    _request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let items = runs()
        .lock()
        .map(|values| values.clone())
        .unwrap_or_default();
    Ok(json!({"items": items}))
}

pub async fn run_scheduled_jobs(handle: &tauri::AppHandle) {
    use tauri::Manager;
    let state = handle.state::<AppState>();
    let manager = handle.state::<DacpManager>();
    let Ok(payload) =
        api_request_collector(&state, "GET", "/api/v1/collector/jobs".into(), None, None).await
    else {
        return;
    };
    let now = OffsetDateTime::now_utc();
    let jobs = payload
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for job in jobs {
        if !job.get("enabled").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let id = job.get("id").and_then(Value::as_str).unwrap_or_default();
        let flow = job.get("flow").cloned().unwrap_or_else(|| json!({}));
        let schedule = flow.get("schedule");
        let last = runs().lock().ok().and_then(|values| {
            values
                .iter()
                .filter(|item| item.job_id == id)
                .max_by_key(|item| item.started_at.clone())
                .map(|item| item.started_at.clone())
        });
        if schedule_due(schedule, last.as_deref(), now) {
            let record = CollectorRunRecord {
                id: uuid::Uuid::new_v4().to_string(),
                job_id: id.to_string(),
                state: "running".into(),
                rows: None,
                upload_state: None,
                error: None,
                started_at: now.unix_timestamp().to_string(),
                finished_at: None,
            };
            let record_id = record.id.clone();
            if let Ok(mut values) = runs().lock() {
                values.push(record);
            }
            let result = run_job(&state, &manager, id).await;
            let (log_state, log_rows, log_error) = match &result {
                Ok(value) => (
                    "succeeded",
                    value.get("rowCount").and_then(Value::as_u64).unwrap_or(0) as usize,
                    String::new(),
                ),
                Err(error) => ("failed", 0, error.to_string()),
            };
            if let Ok(mut values) = runs().lock() {
                if let Some(item) = values.iter_mut().find(|item| item.id == record_id) {
                    item.finished_at = Some(OffsetDateTime::now_utc().unix_timestamp().to_string());
                    match &result {
                        Ok(value) => {
                            item.state = "succeeded".into();
                            item.rows = value
                                .get("rowCount")
                                .and_then(Value::as_u64)
                                .map(|n| n as usize);
                            item.upload_state = value
                                .get("state")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                        }
                        Err(error) => {
                            item.state = "failed".into();
                            item.error = Some(error.to_string());
                        }
                    }
                }
            }
            let _ = api_request_collector(&state, "POST", "/api/v1/collector/runs/log".into(), Some(json!({"jobId": id, "runId": record_id, "state": log_state, "rowCount": log_rows, "error": log_error})), Some(uuid::Uuid::new_v4().to_string())).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CollectorEvent, CollectorManifest, active_flow, apply_transform, expand_dates,
        parse_dacp_result, parse_file_rows, schedule_due, wildcard_match,
    };
    use serde_json::{Value, json};
    use time::{Date, Month};

    #[test]
    fn legacy_flow_gets_start_and_end_boundaries() {
        let flow = json!({
            "nodes": [
                {"id": "source", "data": {"kind": "source"}, "position": {"x": 300, "y": 190}},
                {"id": "write", "data": {"kind": "write"}, "position": {"x": 600, "y": 190}}
            ],
            "edges": [{"id": "edge-source-write", "source": "source", "target": "write"}]
        });
        let active = active_flow(&flow).expect("legacy flow should be upgraded");
        let nodes = active.get("nodes").and_then(Value::as_array).unwrap();
        let edges = active.get("edges").and_then(Value::as_array).unwrap();
        assert_eq!(nodes.len(), 4);
        assert_eq!(edges.len(), 3);
        assert!(
            nodes
                .iter()
                .any(|node| node.pointer("/data/kind") == Some(&json!("start")))
        );
        assert!(
            nodes
                .iter()
                .any(|node| node.pointer("/data/kind") == Some(&json!("end")))
        );
    }

    #[test]
    fn expands_selected_date_variables() {
        let result = expand_dates(
            "SELECT '${taskdate}', '${taskid}', '${pdtaskid}', '${yyyy}'",
            Some("2026-11-05"),
        )
        .unwrap();
        assert_eq!(
            result,
            "SELECT '2026-11-05', '20261105', '20261104', '2026'"
        );
    }

    #[test]
    fn rejects_unknown_date_variables() {
        assert!(expand_dates("SELECT '${unknown}'", Some("2026-11-05")).is_err());
    }

    #[test]
    fn taskid_comment_overrides_selected_date() {
        let result = expand_dates(
            "-- @taskid=20261101\nSELECT '${taskdate}'",
            Some("2026-11-05"),
        )
        .unwrap();
        assert_eq!(result, "-- @taskid=20261101\nSELECT '2026-11-01'");
    }

    #[test]
    fn expands_reference_date_aliases() {
        let names = [
            "taskid taskdate taskidyyyymm month_id taskid_yyyymm yyyy mm dd days weeks Monday dwd logpath hh",
            "d_taskid dtaskid taskid_endday ldtaskid aftermonth_beginday aftermonthbeginday aftermonthyyyymm",
            "lastmonth_endday lastmonthendday last2month_endday last2monthendday last3month_endday last3monthendday last4month_endday last4monthendday last5month_endday last5monthendday last6month_endday last6monthendday last7month_endday last7monthendday last8month_endday last8monthendday last9month_endday last9monthendday last10month_endday last10monthendday last11month_endday last11monthendday last12month_endday last12monthendday",
            "pdtaskid preday pd_taskid pdyyyymm pdyyyy p2dtaskid p2d_taskid p2dyyyymm p3dtaskid p4dtaskid p4d_taskid p5dtaskid p5d_taskid p6dtaskid p6d_taskid p7dtaskid p8dtaskid p30d_taskid",
            "ntaskday today curday mtaskday permrateday m_taskday p_taskid pmm lastmonth_year ptaskid pptaskid ppptaskid pppptaskid",
            "last2month_beginday last3month_beginday first2month_year first3month_year first6month_year p2m_taskid p2m_taskid_day last3month_taskid last5month last6month_taskid first6month_day p6month_day nnntaskid last6month_day last6monthday",
            "lytaskday ytask_day predrateday lytask_day ly_taskday ytask_mon lytaskid ly_taskmonth pyyyy l2ytaskday ply_taskday plytaskid premonthday preyearday q_taskid q_taskidyyyymm quarter_num q_lastdate xjd_firstday lq_lastdate lq_lastdate_ym lq_lastdate_y",
        ].join(" ");
        let sql = names
            .split_whitespace()
            .map(|name| format!("'${{{name}}}'"))
            .collect::<Vec<_>>()
            .join(",");
        let expanded = expand_dates(&sql, Some("2026-10-17")).unwrap();
        assert!(!expanded.contains("${"));
        assert!(expanded.contains("2026-10-01"));
    }

    #[test]
    fn reads_folder_csv_and_matches_pattern() {
        let path =
            std::env::temp_dir().join(format!("rightdata-collector-{}.csv", uuid::Uuid::new_v4()));
        std::fs::write(&path, "id,name\n1,alpha\n2,beta\n").unwrap();
        let rows = parse_file_rows(&path).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("name").and_then(Value::as_str), Some("alpha"));
        assert!(wildcard_match(
            "*.csv",
            path.file_name().unwrap().to_str().unwrap()
        ));
        assert!(!wildcard_match(
            "*.json",
            path.file_name().unwrap().to_str().unwrap()
        ));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn daily_schedule_uses_beijing_time() {
        let local_midnight = Date::from_calendar_date(2026, Month::November, 6)
            .unwrap()
            .with_hms(8, 0, 0)
            .unwrap()
            .assume_utc();
        assert!(schedule_due(
            Some(&json!({"enabled": true, "dailyAt": "08:00"})),
            None,
            local_midnight
        ));
    }

    #[test]
    fn cron_schedule_matches_beijing_minute_once() {
        let now = Date::from_calendar_date(2026, Month::November, 6)
            .unwrap()
            .with_hms(2, 15, 0)
            .unwrap()
            .assume_utc();
        assert!(schedule_due(
            Some(&json!({"enabled": true, "expression": "15 10 * * *"})),
            None,
            now
        ));
        assert!(!schedule_due(
            Some(&json!({"enabled": true, "expression": "15 10 * * *"})),
            Some(&now.unix_timestamp().to_string()),
            now
        ));
    }

    #[test]
    fn parses_dacp_object_rows() {
        let result = parse_dacp_result(
            &json!({"titles": ["probe_value"], "datas": [{"probe_value": 1}]}),
            "SELECT 1".into(),
        );
        assert_eq!(
            result.pointer("/columns/0").and_then(Value::as_str),
            Some("probe_value")
        );
        assert_eq!(
            result
                .pointer("/rows/0/probe_value")
                .and_then(Value::as_i64),
            Some(1)
        );
    }

    #[tokio::test]
    async fn executes_python_row_batch() {
        let manifest = CollectorManifest {
            task_id: "test".into(),
            run_id: "run".into(),
            adapter: "python".into(),
            target: "collector".into(),
            options: json!({"script": "emit({'type':'rowBatch','payload':{'rows':[{'n':1}]}})"}),
        };
        let events = super::run_python(test_python().into(), manifest)
            .await
            .unwrap();
        assert!(events.iter().any(
            |event| matches!(event, CollectorEvent::RowBatch { rows, .. } if rows.len() == 1)
        ));
    }

    #[tokio::test]
    async fn executes_python_main_with_inputs() {
        let manifest = CollectorManifest {
            task_id: "test".into(),
            run_id: "run".into(),
            adapter: "python".into(),
            target: "collector".into(),
            options: json!({
                "inputs": {"arg1": "left", "arg2": "right"},
                "script": "def main(arg1, arg2):\n    return {'result': arg1 + arg2}"
            }),
        };
        let events = super::run_python(test_python().into(), manifest)
            .await
            .unwrap();
        assert!(events.iter().any(|event| matches!(
            event,
            CollectorEvent::PythonResult { outputs }
                if outputs.get("result").and_then(Value::as_str) == Some("leftright")
        )));
    }

    #[tokio::test]
    async fn executes_python_transform() {
        let flow = json!({"nodes": [{"data": {"kind": "transform", "config": {"runtimeId": test_python(), "code": "rows=manifest['options']['inputRows']; rows[0]['n']=rows[0]['n']+1; emit({'type':'rowBatch','payload':{'rows':rows}})"}}}]});
        let rows = apply_transform(&flow, vec![json!({"n": 1})]).await.unwrap();
        assert_eq!(rows[0].get("n").and_then(Value::as_i64), Some(2));
    }

    fn test_python() -> String {
        std::env::var("RIGHTDATA_TEST_PYTHON").unwrap_or_else(|_| {
            if cfg!(windows) { "python".into() } else { "python3".into() }
        })
    }
}
