use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::commands::require_trusted_window;
use crate::dacp::DacpManager;
use crate::error::{Result as CommandResult, TransportError};
use crate::models::{ApiRequestInput, ApiResponse};
use crate::transport::AppState;
use serde_json::{Value, json};
use tauri::Webview;
use time::{Date, OffsetDateTime};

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

pub(crate) fn reject_sensitive(value: &serde_json::Value) -> bool {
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
    environment: &BTreeMap<String, String>,
) -> Result<Vec<CollectorEvent>, String> {
    validate_manifest(&manifest)?;
    let wrapper = r#"import sys,json,contextlib
m=json.loads(sys.stdin.read())
options=m.get('options',{})
# JSON object keys may have been sorted by the transport. Restore the
# projection before main() sees the records, without filling absent fields.
columns=options.get('inputColumns')
if not isinstance(columns,list) or not all(isinstance(c,str) for c in columns):
    columns=[]
records=options.get('inputRows')
if columns and isinstance(records,list):
    for i,row in enumerate(records):
        if isinstance(row,dict):
            ordered={key:row[key] for key in columns if key in row}
            ordered.update(row)
            records[i]=ordered
# The direct parent's rows travel over stdin only once. Preserve independent
# arguments for scripts that mutate a row or inspect manifest.inputRows.
for name in options.pop('_rowArguments', []):
    from copy import deepcopy
    options['inputs'][name]=deepcopy(options['inputRows'])
protocol=sys.stdout
def emit(event):
    print(json.dumps(event, ensure_ascii=False), file=protocol, flush=True)
scope={'manifest':m,'emit':emit}
script=m.get('options',{}).get('script','')
with contextlib.redirect_stdout(sys.stderr):
    exec(compile(script, 'workflow.py', 'exec'), scope, scope)
    main=scope.get('main')
    if callable(main):
        result=main(**m.get('options',{}).get('inputs',{}))
        if result is not None:
            if isinstance(result,dict) and 'columns' not in result:
                rows=result.get('rows')
                if isinstance(rows,list) and all(isinstance(row,dict) for row in rows):
                    # Capture the script's projection before Rust decodes JSON.
                    names={}
                    for row in rows:
                        names.update(row)
                    if not rows or (names.keys()==set(columns) and any(rows is v for v in options.get('inputs',{}).values())):
                        result['columns']=columns
                    else:
                        result['columns']=list(names)
            emit({'type':'pythonResult','payload':{'outputs':result}})
"#;
    let mut command = Command::new(path);
    command
        .envs(environment)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .kill_on_drop(true)
        .arg("-c")
        .arg(wrapper)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 Python: {e}"))?;
    let payload = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    drop(manifest);
    let mut stdin = child.stdin.take().ok_or("Python 输入不可用")?;
    let write = async move {
        stdin.write_all(&payload).await.map_err(|e| e.to_string())?;
        stdin.shutdown().await.map_err(|e| e.to_string())
    };
    let work = async {
        let (written, output) = tokio::join!(write, child.wait_with_output());
        written?;
        output.map_err(|e| e.to_string())
    };
    let output = tokio::time::timeout(std::time::Duration::from_secs(600), work)
        .await
        .map_err(|_| "Python 脚本运行超过 10 分钟")??;
    let mut detail = String::from_utf8_lossy(&output.stderr)
        .chars()
        .rev()
        .take(4000)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    for secret in environment.values().filter(|value| value.len() >= 4) {
        detail = detail.replace(secret, "[已隐藏]");
    }
    if !output.status.success() {
        return Err(format!("Python 执行失败：{detail}"));
    }
    let mut events = Vec::new();
    for line in String::from_utf8(output.stdout)
        .map_err(|_| "采集适配器输出不是 UTF-8".to_string())?
        .lines()
    {
        let event: CollectorEvent =
            serde_json::from_str(&line).map_err(|_| "采集适配器输出协议无效".to_string())?;
        events.push(event);
    }
    if !detail.trim().is_empty() {
        events.push(CollectorEvent::Warning {
            code: "python_log".into(),
            message: detail,
        });
    }
    Ok(events)
}

pub(crate) fn cron_field_matches(field: &str, value: u8, min: u8, max: u8) -> bool {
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

pub(crate) fn cron_matches(expression: &str, now: OffsetDateTime) -> bool {
    let parts: Vec<_> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return false;
    }
    cron_field_matches(parts[0], now.minute(), 0, 59)
        && cron_field_matches(parts[1], now.hour(), 0, 23)
        && cron_calendar_matches(parts[2], parts[3], parts[4], now.date())
}

pub(crate) fn cron_calendar_matches(day: &str, month: &str, week: &str, date: Date) -> bool {
    let weekday = date.weekday().number_days_from_sunday();
    let day_matches = cron_field_matches(day, date.day(), 1, 31);
    let week_matches = cron_field_matches(week, weekday, 0, 7)
        || weekday == 0 && cron_field_matches(week, 7, 0, 7);
    let calendar_matches = if day != "*" && week != "*" {
        day_matches || week_matches
    } else {
        day_matches && week_matches
    };
    calendar_matches && cron_field_matches(month, date.month() as u8, 1, 12)
}

fn payload(mut response: ApiResponse) -> CommandResult<Value> {
    response
        .data
        .get_mut("data")
        .map(Value::take)
        .ok_or_else(|| {
            crate::error::TransportError::server(
                500,
                "invalid_response",
                "服务端返回格式无效",
                response.request_id,
            )
        })
}

pub(crate) async fn api_request_collector(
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
    manager: tauri::State<'_, DacpManager>,
    request: Option<Value>,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::list(
        &state,
        &manager,
        request
            .as_ref()
            .and_then(|v| v.get("scope"))
            .and_then(Value::as_str)
            .unwrap_or("local"),
    )
    .await
}
#[tauri::command]
pub async fn collector_job_save(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    input: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::save(&state, &manager, input).await
}
#[tauri::command]
pub async fn collector_job_delete(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::delete(
        &state,
        &manager,
        request.get("id").and_then(Value::as_str).unwrap_or(""),
    )
    .await
}
#[tauri::command]
pub async fn collector_job_transfer(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::transfer(&state, &manager, request).await
}

#[cfg(test)]
pub(crate) use crate::workflow::dates::expand_dates;

pub(crate) async fn run_dacp_sql(
    manager: &DacpManager,
    state: &AppState,
    config: Value,
) -> CommandResult<Value> {
    run_dacp_mode(manager, state, config, false).await
}

pub(crate) async fn run_dacp_mode(
    manager: &DacpManager,
    state: &AppState,
    mut config: Value,
    direct_preview: bool,
) -> CommandResult<Value> {
    let credential = manager.load_credential(state).await?;
    let sql = config
        .get_mut("sql")
        .map(Value::take)
        .and_then(|value| match value {
            Value::String(s) if !s.trim().is_empty() => Some(s),
            _ => None,
        })
        .ok_or_else(|| {
            TransportError::validation("collector_sql_required", "集市数据源缺少 SQL")
        })?;
    let field = |name: &str| {
        config[name]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let ds_name = field("dsName").ok_or_else(|| {
        TransportError::validation(
            "collector_dacp_source_required",
            "请在流程设置的 DACP 连接中选择数据源",
        )
    })?;
    let ds_schema = field("dsSchema").ok_or_else(|| {
        TransportError::validation(
            "collector_dacp_schema_required",
            "请在流程设置的 DACP 连接中填写模式",
        )
    })?;
    let body = json!({
        "dsName":ds_name, "dsSchema":ds_schema, "env":field("env").unwrap_or("prod"),
        "runEnv":field("runEnv").unwrap_or("METADBS"), "queueName":field("queueName").unwrap_or(""),
        "teamName":field("teamName").unwrap_or(""), "limit":config["limit"],
        "dimcode":"", "isExplain":false, "hasRemote":"false"
    });
    crate::dacp_rows::fetch_mode(&credential, body, sql, direct_preview).await
}

fn dacp_auth_error() -> TransportError {
    TransportError::validation("dacp_auth_required", "DACP 登录已失效，请更新系统凭据")
}

fn dacp_client() -> CommandResult<&'static reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if CLIENT.get().is_none() {
        // Internal DACP is reached directly. Keep credentials request-scoped
        // and never forward a cookie to a redirect destination.
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(1)
            .build()
            .map_err(TransportError::from_reqwest)?;
        let _ = CLIENT.set(client);
    }
    Ok(CLIENT.get().unwrap())
}

async fn dacp_json(
    credential: &str,
    request: reqwest::RequestBuilder,
    stage: &str,
    timeout_secs: u64,
) -> CommandResult<Value> {
    let transport_error = |err: reqwest::Error| {
        let mut error = TransportError::from_reqwest(err);
        if error.code == "request_timeout" {
            error.message = format!("DACP {stage}请求超时（上限 {timeout_secs} 秒）");
        }
        error
    };
    let response = request
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .header("Cookie", format!("JSESSIONID={credential}"))
        .header("X-Requested-With", "XMLHttpRequest")
        .header(
            "Referer",
            "http://135.10.141.31:9000/dacp/dataquery/data_query",
        )
        .header("Accept", "application/json, text/plain, */*")
        .send()
        .await
        .map_err(transport_error)?;
    let status = response.status();
    if status.is_redirection() || matches!(status.as_u16(), 401 | 403) {
        return Err(dacp_auth_error());
    }
    if matches!(status.as_u16(), 408 | 504) {
        return Err(TransportError::server(
            status.as_u16(),
            "dacp_gateway_timeout",
            format!("DACP {stage}服务端超时（HTTP {}）", status.as_u16()),
            None,
        ));
    }
    if !status.is_success() {
        return Err(TransportError::server(
            status.as_u16(),
            "dacp_query_failed",
            "DACP 服务请求失败",
            None,
        ));
    }
    let bytes = response.bytes().await.map_err(transport_error)?;
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'<') {
        return Err(dacp_auth_error());
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| TransportError::validation("dacp_response_invalid", "DACP 返回了无效结果"))
}

pub(crate) async fn check_dacp_session(credential: &str) -> CommandResult<()> {
    let member = dacp_json(
        credential,
        dacp_client()?.get("http://135.10.141.31:9000/dacp/dataps/user/member"),
        "登录检查",
        12,
    )
    .await?;
    if member
        .pointer("/team/teamName")
        .or_else(|| member.pointer("/data/team/teamName"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        Ok(())
    } else {
        Err(dacp_auth_error())
    }
}

fn dacp_sql_error(message: &str, request: &Value) -> TransportError {
    if let Some(error) = dacp_team_permission_error(message, request) {
        return error;
    }
    let normalized = message.to_ascii_lowercase();
    if message.contains("登录")
        || normalized.contains("login")
        || normalized.contains("session expired")
        || normalized.contains("invalid session")
        || normalized.contains("token expired")
        || message.contains("会话失效")
        || message.contains("会话过期")
        || normalized.contains("token已失效")
    {
        return dacp_auth_error();
    }
    if !message.contains("权限")
        && !message.contains("授权")
        && !normalized.contains("permission")
        && (normalized.contains("connection is closed")
            || normalized.contains("connection has been closed")
            || normalized.contains("connection already closed")
            || normalized.contains("connection was closed")
            || message.contains("连接已关闭")
            || message.contains("连接已经关闭")
            || message.contains("连接已被关闭"))
    {
        return TransportError::validation("dacp_connection_closed", "DACP 数据库连接已关闭");
    }
    if normalized.contains("listagg")
        && (normalized.contains("overflow") || normalized.contains("exceed"))
    {
        return TransportError::validation(
            "dacp_result_too_large",
            "集市聚合结果超过长度上限，请缩小查询范围",
        );
    }
    TransportError::validation(
        "dacp_sql_failed",
        if message.is_empty() {
            "DACP SQL 执行失败"
        } else {
            message
        },
    )
}

pub(crate) async fn fetch_dacp_page(credential: &str, body: Value) -> CommandResult<Value> {
    let mut value = dacp_json(
        credential,
        dacp_client()?
            .post(DACP_SQL_URL)
            .header("Content-Type", "application/json;charset=UTF-8")
            .json(&body),
        "SQL 查询",
        300,
    )
    .await?;
    if !value
        .get("success")
        .and_then(Value::as_bool)
        .or_else(|| value.pointer("/data/success").and_then(Value::as_bool))
        .unwrap_or(false)
    {
        let message = ["/msg", "/data/msg", "/results/0/msg", "/data/results/0/msg"]
            .iter()
            .find_map(|key| {
                value
                    .pointer(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default();
        return Err(dacp_sql_error(message, &body));
    }
    let path = if value["results"].is_array() {
        "/results"
    } else {
        "/data/results"
    };
    let results = value
        .pointer_mut(path)
        .and_then(Value::as_array_mut)
        .ok_or_else(|| {
            TransportError::validation("dacp_response_invalid", "DACP 没有返回 SQL 结果")
        })?;
    validate_dacp_results(results, &body)?;
    Ok(parse_dacp_result(results[0].take()))
}

fn dacp_team_permission_error(message: &str, request: &Value) -> Option<TransportError> {
    if !message.contains("团队")
        || !(message.contains("没有授权") || message.contains("请切换团队"))
    {
        return None;
    }
    let team = request["teamName"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or("（未填写）");
    let source = request["dsName"].as_str().unwrap_or("所选数据源");
    Some(TransportError::validation(
        "dacp_team_permission_denied",
        format!(
            "DACP 团队 {team} 无权访问数据源 {source}。请核对流程设置中的团队名和数据源，或在 DACP 中确认授权。"
        ),
    ))
}

fn validate_dacp_results(results: &[Value], request: &Value) -> CommandResult<()> {
    if results.is_empty() {
        return Err(TransportError::validation(
            "dacp_response_invalid",
            "DACP 没有返回 SQL 结果",
        ));
    }
    for result in results {
        let msg = result.get("msg").and_then(Value::as_str).unwrap_or("");
        if result.get("success") == Some(&Value::Bool(false)) {
            return Err(dacp_sql_error(msg, request));
        }
        if !msg.is_empty() {
            let error = dacp_sql_error(msg, request);
            if error.code != "dacp_sql_failed" {
                return Err(error);
            }
        }
        if !result
            .get("titles")
            .or_else(|| result.get("columns"))
            .is_some_and(Value::is_array)
            || !result
                .get("datas")
                .or_else(|| result.get("rows"))
                .is_some_and(Value::is_array)
        {
            return Err(TransportError::validation(
                "dacp_response_invalid",
                "DACP 结果缺少列或行数据，未执行后续节点",
            ));
        }
    }
    Ok(())
}

fn parse_dacp_result(mut first: Value) -> Value {
    let mut take = |primary: &str, fallback: &str| {
        let key = if first[primary].is_array() {
            primary
        } else {
            fallback
        };
        match first[key].take() {
            Value::Array(items) => items,
            _ => Vec::new(),
        }
    };
    let columns = take("titles", "columns");
    let mut rows = take("datas", "rows");
    for row in &mut rows {
        if row.is_array() {
            let mut fields = serde_json::Map::new();
            let cells = row.as_array_mut().unwrap();
            for (key, cell) in columns.iter().zip(cells.iter_mut()) {
                if let Some(name) = key.as_str() {
                    fields.insert(name.to_owned(), cell.take());
                }
            }
            *row = Value::Object(fields);
        }
    }
    let mut result = json!({});
    result["columns"] = Value::Array(columns);
    result["rows"] = Value::Array(rows);
    result
}

#[tauri::command]
pub async fn collector_preview(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
    progress: tauri::ipc::Channel<Value>,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    let agent = request
        .get("agent")
        .filter(|value| !value.is_null())
        .map(|value| {
            crate::dacp::require_main(&window)?;
            serde_json::from_value::<crate::workflow::AgentWorkflowTest>(value.clone())
                .map_err(|_| TransportError::validation("workflow_invalid", "Agent 测试参数无效"))
        })
        .transpose()?;
    crate::workflow::preview(
        &state,
        &manager,
        request.get("flow").cloned().unwrap_or(Value::Null),
        request.get("date").and_then(Value::as_str),
        Some(&progress),
        agent.as_ref(),
    )
    .await
}

#[tauri::command]
pub async fn workflow_file_dialog(
    window: Webview,
    app: tauri::AppHandle,
    kind: String,
) -> CommandResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    crate::dacp::require_main(&window)?;
    let (filter, extensions): (&str, &[&str]) = match kind.as_str() {
        "spreadsheet-source" => ("Excel", &["xls", "xlsx"]),
        "data-file" => ("数据文件", &["xls", "xlsx", "csv", "txt", "tsv"]),
        "text-source" => ("文本数据", &["csv", "tsv", "txt"]),
        "json-source" => ("JSON", &["json"]),
        "excel" | "excel-write" => ("Excel", &["xlsx"]),
        _ => {
            return Err(TransportError::validation(
                "workflow_invalid",
                "文件类型无效",
            ));
        }
    };
    let mut dialog = app.dialog().file().add_filter(filter, extensions);
    if let Some(main) = tauri::Manager::get_window(&app, "main") {
        dialog = dialog.set_parent(&main);
    }
    let choice = if kind == "excel-write" {
        dialog.set_file_name("数据.xlsx").blocking_save_file()
    } else {
        dialog.blocking_pick_file()
    };
    choice
        .map(|path| {
            path.into_path()
                .map(|p| p.to_string_lossy().into_owned())
                .map_err(|_| TransportError::validation("workflow_invalid", "请选择本机文件"))
        })
        .transpose()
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

#[tauri::command]
pub async fn collector_run_start(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::run(&state, &manager, request).await
}
#[tauri::command]
pub async fn collector_run_pause(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Value,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::pause(
        &state,
        &manager,
        request.get("id").and_then(Value::as_str).unwrap_or(""),
    )
    .await
}
#[tauri::command]
pub async fn collector_run_list(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: Option<Value>,
) -> CommandResult<Value> {
    require_trusted_window(&window)?;
    crate::workflow::log_page(&state, &manager, request.as_ref().unwrap_or(&Value::Null)).await
}
pub async fn run_scheduled_jobs(handle: &tauri::AppHandle) {
    use tauri::Manager;
    let _ =
        crate::workflow::tick(&handle.state::<AppState>(), &handle.state::<DacpManager>()).await;
}

#[cfg(test)]
mod tests {
    use super::{
        CollectorEvent, CollectorManifest, dacp_team_permission_error, expand_dates,
        parse_dacp_result, validate_dacp_results,
    };
    use serde_json::{Value, json};

    #[test]
    fn reports_dacp_team_and_source_on_authorization_failure() {
        let request = json!({"teamName":"GROUP_MKT_999","dsName":"VERTICA_MKT_9Z999_1"});
        let message = "执行自定义sql失败:RuntimeException:该团队没有授权该库的权限,请切换团队执行";
        let error =
            validate_dacp_results(&[json!({"success":false,"msg":message})], &request).unwrap_err();
        assert_eq!(error.code, "dacp_team_permission_denied");
        assert!(error.message.contains("GROUP_MKT_999"));
        assert!(error.message.contains("VERTICA_MKT_9Z999_1"));
        assert!(!error.message.contains("RuntimeException"));
        assert!(dacp_team_permission_error("SQL 语法错误", &request).is_none());
    }
    #[test]
    fn only_closed_sql_connections_can_fail_over() {
        for (msg, code) in [
            (
                "[VJDBC](100161) The connection is closed.",
                "dacp_connection_closed",
            ),
            ("执行失败，连接已关闭", "dacp_connection_closed"),
            ("登录已失效，连接已关闭", "dacp_auth_required"),
            ("permission denied", "dacp_sql_failed"),
            ("connection refused", "dacp_sql_failed"),
            ("(100161) unrelated error", "dacp_sql_failed"),
        ] {
            let error = validate_dacp_results(&[json!({"success":false,"msg":msg})], &json!({}))
                .unwrap_err();
            assert_eq!(error.code, code);
        }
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
    fn parses_dacp_object_rows() {
        let result =
            parse_dacp_result(json!({"titles": ["probe_value"], "datas": [{"probe_value": 1}]}));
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
        let events = super::run_python(test_python().into(), manifest, &Default::default())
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
                "script": "import os\ndef main(arg1, arg2):\n    assert os.environ['RIGHTDATA_WORKFLOW_TEST'] == 'child-only'\n    return {'result': arg1 + arg2}"
            }),
        };
        let before = std::env::var_os("RIGHTDATA_WORKFLOW_TEST");
        let environment = [("RIGHTDATA_WORKFLOW_TEST".into(), "child-only".into())].into();
        let events = super::run_python(test_python().into(), manifest, &environment)
            .await
            .unwrap();
        assert_eq!(std::env::var_os("RIGHTDATA_WORKFLOW_TEST"), before);
        assert!(events.iter().any(|event| matches!(
            event,
            CollectorEvent::PythonResult { outputs }
                if outputs.get("result").and_then(Value::as_str) == Some("leftright")
        )));
    }

    #[tokio::test]
    async fn python_preserves_projection_and_respects_explicit_output() {
        for (expression, expected) in [
            ("{'rows': rows}", json!(["z", "a"])),
            ("{'rows': []}", json!(["z", "a"])),
            ("{'rows': rows, 'columns':['a','z']}", json!(["a", "z"])),
            (
                "{'rows': [{'z':1,'new':2},{'a':3}]}",
                json!(["z", "new", "a"]),
            ),
            ("{'rows': [{'a':2,'z':1}]}", json!(["a", "z"])),
        ] {
            let manifest = CollectorManifest {
                task_id: "20261208".into(),
                run_id: "projection".into(),
                adapter: "workflow-python".into(),
                target: "local".into(),
                options: json!({"inputs":{"rows":null},"inputRows":[{"a":2,"z":1}],
                    "inputColumns":["z","a"],"_rowArguments":["rows"],
                    "script":format!("def main(rows):\n    assert list(rows[0]) == ['z','a']\n    return {expression}")}),
            };
            let events = super::run_python(test_python().into(), manifest, &Default::default())
                .await
                .unwrap();
            assert!(
                matches!(&events[0],CollectorEvent::PythonResult {outputs} if outputs["columns"]==expected)
            );
        }
    }

    #[tokio::test]
    async fn direct_rows_are_independent_in_python() {
        let manifest = CollectorManifest {
            task_id: "20261208".into(),
            run_id: "row-input".into(),
            adapter: "workflow-python".into(),
            target: "local".into(),
            options: json!({
                "inputs":{"rows":null, "other":null},
                "inputRows":[{"nested":[1]}],
                "_rowArguments":["rows","other"],
                "script": "def main(rows,other):\n    rows[0]['nested'][0]=2\n    assert other[0]['nested']==[1] and manifest['options']['inputRows']==other\n    return {'rows':rows}"
            }),
        };
        let events = super::run_python(test_python().into(), manifest, &Default::default())
            .await
            .unwrap();
        assert!(
            events
                .iter()
                .any(|e| matches!(e, CollectorEvent::PythonResult { outputs }
            if outputs["rows"][0]["nested"][0] == 2))
        );
    }

    fn test_python() -> String {
        std::env::var("RIGHTDATA_TEST_PYTHON").unwrap_or_else(|_| {
            if cfg!(windows) {
                "python".into()
            } else {
                "python3".into()
            }
        })
    }
}
