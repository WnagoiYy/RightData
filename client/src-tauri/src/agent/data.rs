use super::{Page, invalid, tools::Bridge};
use crate::{
    collector::{CollectorEvent, CollectorManifest, run_python},
    commands::read_download_response,
    dacp::DacpManager,
    error::{Result, TransportError},
    models::ApiRequestInput,
    transport::{AppState, build_api_url},
    workflow::configured_runtime,
};
use calamine::{Reader, open_workbook_auto_from_rs};
use rig::{completion::ToolDefinition, tool::Tool};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    io::Cursor,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::Manager;
use tokio::sync::OnceCell;

const FILE_LIMIT: u64 = 4 * 1024 * 1024;
const ROW_LIMIT: usize = 20_000;

async fn get(state: &AppState, path: &str) -> Result<Value> {
    let mut response = state
        .api_request(ApiRequestInput {
            method: "GET".into(),
            path: path.into(),
            query: Default::default(),
            headers: Default::default(),
            body: None,
            timeout_ms: Some(15_000),
            idempotency_key: None,
        })
        .await?;
    response
        .data
        .get_mut("data")
        .map(Value::take)
        .ok_or_else(|| invalid("业务接口返回内容无效"))
}

pub(super) fn has_page(menus: &Value, page: &str) -> bool {
    menus["systemItems"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["page"] == page))
}

pub(super) fn is_report(page: &Page, menus: &Value) -> bool {
    page.route.strip_prefix("resource:").is_some_and(|menu| {
        menus["items"].as_array().is_some_and(|items| {
            items.iter().any(|item| {
                item["id"] == menu
                    && (item["resourceKind"] == "report" || page.details["report"].is_object())
            })
        })
    })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppliedReport {
    resource_id: String,
    version: i64,
    query: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReportAnalysisArgs {
    group_by: Option<String>,
    metric: Option<String>,
}

#[derive(Deserialize)]
struct ReportWorkflow {
    applied: AppliedReport,
    analyses: Vec<ReportAnalysisArgs>,
}

fn report_workflow(config: &Value) -> Result<ReportWorkflow> {
    let plan: ReportWorkflow = serde_json::from_value(config.clone())
        .map_err(|_| invalid("请从报表分析结果生成流程节点"))?;
    if plan.applied.resource_id.is_empty()
        || plan.applied.resource_id.chars().count() > 100
        || plan.applied.version < 1
        || !plan.applied.query.is_object()
        || !(1..=8).contains(&plan.analyses.len())
    {
        return Err(invalid("报表分析流程配置无效"));
    }
    Ok(plan)
}

pub(crate) fn validate_report_workflow(config: &Value) -> Result<()> {
    report_workflow(config).map(|_| ())
}

pub(crate) async fn authorize_report_workflow(state: &AppState) -> Result<()> {
    let menus = ensure_access(state).await?;
    if !has_page(&menus, "collector") {
        return Err(TransportError::server(
            403,
            "workflow_forbidden",
            "当前账号没有流程开发权限",
            None,
        ));
    }
    Ok(())
}

pub(crate) async fn execute_report_workflow(
    state: &AppState,
    runtime: &str,
    config: &Value,
) -> Result<Value> {
    let plan = report_workflow(config)?;
    let generation = state.mcp_generation().await?;
    authorize_report_workflow(state).await?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录会话已切换"));
    }
    let source = fetch_report(state, &plan.applied).await?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录会话已切换"));
    }
    let mut output = json!({"report":source["report"], "totalRows":source["totalRows"],
        "analyzedRows":source["analyzedRows"], "complete":source["complete"]});
    let count = plan.analyses.len();
    let mut batch = run_analysis(runtime, source, json!({"analyses":plan.analyses}), count).await?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录会话已切换"));
    }
    if let Some(error) = batch["error"].as_str() {
        return Err(invalid(error));
    }
    let results = batch
        .get_mut("analyses")
        .and_then(Value::as_array_mut)
        .filter(|items| items.len() == count)
        .ok_or_else(|| invalid("报表分析结果不完整"))?;
    let mut rows = Vec::new();
    for result in results {
        if let Some(error) = result["error"].as_str() {
            return Err(invalid(error));
        }
        remove_filter_values(result);
        if let Some(groups) = result["groups"].as_array() {
            for group in groups {
                let mut row = group.clone();
                row["groupBy"] = result["groupBy"].clone();
                row["metric"] = result["metric"].clone();
                rows.push(row);
            }
        } else if let Some(metrics) = result["metrics"].as_object() {
            for (field, stats) in metrics {
                let mut row = stats.clone();
                row["metric"] = json!(field);
                rows.push(row);
            }
        }
    }
    output["analyses"] = batch["analyses"].take();
    output["rowCount"] = json!(rows.len());
    output["rows"] = Value::Array(rows);
    Ok(output)
}

fn remove_filter_values(output: &mut Value) {
    fn remove(items: &mut Vec<Value>) {
        for item in items {
            if let Some(fields) = item.as_object_mut() {
                fields.remove("filterValue");
            }
        }
    }
    if let Some(groups) = output.get_mut("groups").and_then(Value::as_array_mut) {
        remove(groups);
    }
    if let Some(dimensions) = output.get_mut("dimensions").and_then(Value::as_object_mut) {
        for dimension in dimensions.values_mut() {
            if let Some(top) = dimension.get_mut("top").and_then(Value::as_array_mut) {
                remove(top);
            }
        }
    }
}

async fn fetch_report(state: &AppState, report: &AppliedReport) -> Result<Value> {
    let mut path = url::Url::parse("http://localhost/api/v1/resources/").unwrap();
    path.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(&report.resource_id)
        .push("analysis-rows");
    let response = state
        .api_request(ApiRequestInput {
            method: "POST".into(),
            path: path.path().into(),
            query: Default::default(),
            headers: Default::default(),
            timeout_ms: Some(45_000),
            idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
            body: Some(json!({
                "version": report.version,
                "definitionId": report.query["definitionId"].as_str().unwrap_or_default(),
                "params": report.query["params"], "filters": report.query["filters"],
                "orderBy": report.query["orderBy"],
            })),
        })
        .await?;
    let data = &response.data["data"];
    let rows = data["rows"]
        .as_array()
        .ok_or_else(|| invalid("报表分析接口返回异常"))?;
    let total = data["total"]
        .as_u64()
        .ok_or_else(|| invalid("报表记录总数无效"))?;
    Ok(json!({
        "kind":"json", "text":data["rows"].to_string(),
        "report":data["report"], "fields":data["fields"], "hasFilters":data["hasFilters"],
        "totalRows":total, "analyzedRows":rows.len(), "complete":rows.len() as u64 == total,
    }))
}

pub(super) struct ReportTool {
    report: Option<AppliedReport>,
    route: String,
    bridge: Bridge,
    source: OnceCell<Value>,
    fields_sent: AtomicBool,
}

impl ReportTool {
    pub fn new(page: &Page, bridge: Bridge) -> Self {
        Self {
            report: serde_json::from_value(page.details["report"]["applied"].clone()).ok(),
            route: page.route.clone(),
            bridge,
            source: OnceCell::new(),
            fields_sent: AtomicBool::new(false),
        }
    }

    async fn execute(&self, args: Value) -> Result<Value> {
        let report = self
            .report
            .as_ref()
            .ok_or_else(|| invalid("当前报表尚未成功加载。请先等待查询完成或在页面重新查询"))?;
        self.bridge.check().await?;
        let state = self.bridge.app.state::<AppState>();
        ensure_access(&state).await?;
        self.bridge.check().await?;
        let source = self
            .source
            .get_or_try_init(|| async {
                let step = self.bridge.start_activity("读取当前报表");
                let source = fetch_report(&state, report).await;
                self.bridge.finish_activity(
                    step,
                    source
                        .as_ref()
                        .map(|data| {
                            format!(
                                "{} · 匹配 {} 条",
                                data["report"].as_str().unwrap_or("报表"),
                                data["totalRows"]
                            )
                        })
                        .map_err(|error| error.message.clone()),
                    None,
                );
                source
            })
            .await?;
        self.bridge.check().await?;
        let step = self.bridge.start_activity("统计报表数据");
        let result = async {
            let runtime =
                configured_runtime(&state, &self.bridge.app.state::<DacpManager>()).await?;
            let output = analyze(runtime, source.clone(), &args).await?;
            if let Some(message) = output["error"].as_str().map(str::to_owned) {
                return Ok::<_, TransportError>((output, Err(message), None));
            }
            let detail = if output["complete"] == true {
                format!("已统计 {} 条", output["analyzedRows"])
            } else {
                format!(
                    "已统计 {} / {} 条",
                    output["analyzedRows"], output["totalRows"]
                )
            };
            let artifact = json!({"route":self.route, "applied":report, "result":output});
            Ok((output, Ok(detail), Some(artifact)))
        }
        .await;
        match result {
            Ok((mut output, detail, artifact)) => {
                self.bridge.finish_activity(step, detail, artifact);
                prepare_report_reply(&mut output, &self.fields_sent);
                Ok(output)
            }
            Err(error) => {
                self.bridge
                    .finish_activity(step, Err(error.message.clone()), None);
                Err(error)
            }
        }
    }
}

fn prepare_report_reply(output: &mut Value, fields_sent: &AtomicBool) {
    remove_filter_values(output);
    // This tool and its immutable report snapshot only live for one model
    // turn. The first result remains in Rig's tool history for later steps.
    // The UI artifact above always retains the complete schema and filters.
    if output.get("error").is_none()
        && output["fields"].is_array()
        && fields_sent.swap(true, Ordering::Relaxed)
        && let Some(result) = output.as_object_mut()
    {
        result.remove("fields");
    }
}

impl Tool for ReportTool {
    const NAME: &'static str = "analyze_current_report";
    type Error = TransportError;
    type Args = Value;
    type Output = Value;

    async fn definition(&self, _: String) -> ToolDefinition {
        ToolDefinition {
            name: self.name(),
            description: "分析聊天发送时当前打开的报表，沿用已应用的筛选与报表权限，跨页取数。概览传空对象。按字段分组或汇总时，groupBy 和 metric 可使用报表显示名称或字段名，例如地区、金额。complete 为 false 时，统计只代表已分析记录。".into(),
            parameters: json!({"type":"object","properties":{"groupBy":{"type":"string"},"metric":{"type":"string"}},"additionalProperties":false}),
        }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        match self.execute(args).await {
            Ok(result) => Ok(result),
            Err(error) if error.status == Some(401) || error.code == "agent_forbidden" => {
                Err(error)
            }
            Err(error) => Ok(json!({"error":error.message,"code":error.code})),
        }
    }
}

pub(super) async fn ensure_access(state: &AppState) -> Result<Value> {
    let menus = get(state, "/api/v1/menus").await?;
    if !has_page(&menus, "agent") {
        return Err(TransportError::server(
            403,
            "agent_forbidden",
            "当前账号没有 AI 助手菜单权限",
            None,
        ));
    }
    Ok(menus)
}

#[derive(Clone, Copy)]
pub(super) enum Action {
    Menus,
    Files,
    PythonVersion,
    Analyze,
}

pub(super) struct DataTool {
    action: Action,
    bridge: Bridge,
}

impl DataTool {
    pub fn new(action: Action, bridge: Bridge) -> Self {
        Self { action, bridge }
    }
}

impl Tool for DataTool {
    const NAME: &'static str = "rightdata_data";
    type Error = TransportError;
    type Args = Value;
    type Output = Value;

    fn name(&self) -> String {
        match self.action {
            Action::Menus => "list_my_menus",
            Action::Files => "list_files",
            Action::PythonVersion => "python_version",
            Action::Analyze => "python_analyze",
        }
        .into()
    }

    async fn definition(&self, _: String) -> ToolDefinition {
        let (description, parameters) = match self.action {
            Action::Menus => (
                "列出当前登录账号能访问的系统菜单和业务菜单。不能查询其他账号。",
                json!({"type":"object","properties":{}}),
            ),
            Action::Files => (
                "搜索当前账号在文件管理中可见的文件，返回文件名、大小以及用于分析的文件 ID。",
                json!({"type":"object","properties":{"search":{"type":"string"}}}),
            ),
            Action::PythonVersion => (
                "执行系统设置中指定的 Python，返回实际解释器版本。",
                json!({"type":"object","properties":{}}),
            ),
            Action::Analyze => (
                "用系统设置中的 Python 统计文件管理中的 CSV、TSV、JSON、XLSX 或聊天中明确提供的行。先用 list_files 查文件 ID。可按一个字段分组，指定数值列计算数量、合计、平均、最小、最大。未指定数值列时只做计数。不会返回完整原始数据。",
                json!({"type":"object","properties":{
                    "fileId":{"type":"string"},"rows":{"type":"array","items":{"type":"object"}},
                    "sheet":{"type":"string"},"groupBy":{"type":"string"},"metric":{"type":"string"}
                },"additionalProperties":false}),
            ),
        };
        ToolDefinition {
            name: self.name(),
            description: description.into(),
            parameters,
        }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        let label = match self.action {
            Action::Menus => "读取授权菜单",
            Action::Files => "查找业务文件",
            Action::PythonVersion => "检查 Python 环境",
            Action::Analyze => "执行数据分析",
        };
        let step = self.bridge.start_activity(label);
        let result = self.execute(args).await;
        let detail = match &result {
            Ok(data) if data["error"].is_string() => {
                Err(data["error"].as_str().unwrap_or_default().to_owned())
            }
            Ok(data) => Ok(data["rowCount"]
                .as_u64()
                .map(|rows| format!("已统计 {rows} 条"))
                .unwrap_or_default()),
            Err(error) => Err(error.message.clone()),
        };
        self.bridge.finish_activity(step, detail, None);
        match result {
            Ok(result) => Ok(result),
            Err(error) if error.status == Some(401) || error.code == "agent_forbidden" => {
                Err(error)
            }
            Err(error) => Ok(json!({"error":error.message,"code":error.code})),
        }
    }
}

impl DataTool {
    async fn execute(&self, args: Value) -> Result<Value> {
        self.bridge.check().await?;
        let state = self.bridge.app.state::<AppState>();
        let menus = ensure_access(&state).await?;
        self.bridge.check().await?;
        match self.action {
            Action::Menus => Ok(menu_list(&menus)),
            Action::Files => {
                require_files(&menus)?;
                let listing = get(&state, "/api/v1/files").await?;
                let needle = args["search"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_lowercase();
                let found = listing["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|item| {
                        item["name"].as_str().is_some_and(|name| {
                            needle.is_empty() || name.to_lowercase().contains(&needle)
                        })
                    });
                Ok(list_page(
                    found,
                    100,
                    |item| json!({"id":item["id"],"name":item["name"],"size":item["size"],"updatedAt":item["updatedAt"]}),
                ))
            }
            Action::PythonVersion | Action::Analyze => {
                let runtime =
                    configured_runtime(&state, &self.bridge.app.state::<DacpManager>()).await?;
                self.bridge.check().await?;
                let scope = if matches!(self.action, Action::PythonVersion) {
                    json!({"kind":"version"})
                } else if let Some(id) = args["fileId"].as_str() {
                    require_files(&menus)?;
                    if args["rows"].as_array().is_some_and(|rows| !rows.is_empty()) {
                        return Err(invalid("请选择文件或聊天数据"));
                    }
                    file_input(&state, self.bridge.generation, id, args["sheet"].as_str()).await?
                } else {
                    let rows = args["rows"]
                        .as_array()
                        .ok_or_else(|| invalid("请选择文件或提供数据行"))?;
                    if rows.len() > ROW_LIMIT
                        || args["rows"].to_string().len() > FILE_LIMIT as usize
                    {
                        return Err(invalid("分析数据超过 4 MB 或 20,000 行"));
                    }
                    json!({"kind":"rows","rows":rows})
                };
                self.bridge.check().await?;
                analyze(runtime, scope, &args).await
            }
        }
    }
}

fn require_files(menus: &Value) -> Result<()> {
    if !has_page(menus, "files") {
        return Err(TransportError::server(
            403,
            "files_forbidden",
            "当前账号没有文件管理权限",
            None,
        ));
    }
    Ok(())
}

fn list_page<'a>(
    mut items: impl Iterator<Item = &'a Value>,
    limit: usize,
    project: impl Fn(&Value) -> Value,
) -> Value {
    let page: Vec<_> = items.by_ref().take(limit).map(project).collect();
    let count = page.len() + items.count();
    let mut output = json!({"count": count});
    output["items"] = Value::Array(page);
    output
}

fn menu_list(menus: &Value) -> Value {
    let items = ["systemItems", "items"]
        .into_iter()
        .flat_map(|key| menus[key].as_array().into_iter().flatten())
        .filter(|item| {
            item["page"].as_str().is_some()
                || item["resourceId"].as_str().is_some_and(|id| !id.is_empty())
        });
    list_page(
        items,
        300,
        |item| json!({"id":item["id"],"name":item["name"],"page":item["page"],"resourceKind":item["resourceKind"],"hidden":item["hidden"] == true}),
    )
}

async fn file_input(
    state: &AppState,
    generation: u64,
    id: &str,
    sheet: Option<&str>,
) -> Result<Value> {
    if id.is_empty()
        || id.len() > 100
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(invalid("文件标识无效"));
    }
    let listing = get(state, "/api/v1/files").await?;
    let file = listing["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["id"] == id)
        .ok_or_else(|| invalid("在文件管理中找不到当前账号可读的文件"))?;
    let name = file["name"].as_str().ok_or_else(|| invalid("文件名无效"))?;
    let kind = name
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(kind.as_str(), "csv" | "tsv" | "json" | "xlsx") {
        return Err(invalid("仅支持分析 CSV、TSV、JSON 和 XLSX 文件"));
    }
    if file["size"].as_u64().is_some_and(|size| size > FILE_LIMIT) {
        return Err(invalid("文件大于 4 MB，请拆分后分析"));
    }
    let (client, base, token) = state.mcp_connection(generation).await?;
    let url = build_api_url(
        &base,
        &format!("/api/v1/files/{id}/download"),
        &Default::default(),
    )?;
    let response = client
        .get(url)
        .bearer_auth(token.as_str())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(TransportError::from_reqwest)?;
    let bytes = read_download_response(response, FILE_LIMIT).await?;
    if kind == "xlsx" {
        let sheet = sheet.map(str::to_owned);
        let name = name.to_owned();
        return tokio::task::spawn_blocking(move || spreadsheet(bytes, &name, sheet.as_deref()))
            .await
            .map_err(|_| invalid("无法读取 Excel 文件"))?;
    }
    let text = String::from_utf8(bytes).map_err(|_| invalid("请将文本文件保存为 UTF-8 编码"))?;
    Ok(json!({"kind":kind,"name":name,"text":text.trim_start_matches('\u{feff}')}))
}

fn spreadsheet(bytes: Vec<u8>, name: &str, sheet: Option<&str>) -> Result<Value> {
    let archive =
        zip::ZipArchive::new(Cursor::new(&bytes)).map_err(|_| invalid("Excel 文件格式无效"))?;
    if archive.len() > 300
        || archive
            .decompressed_size()
            .is_none_or(|size| size > 32 * 1024 * 1024)
    {
        return Err(invalid("Excel 解压体积超出分析限制"));
    }
    drop(archive);
    let mut book = open_workbook_auto_from_rs(Cursor::new(bytes))
        .map_err(|_| invalid("无法打开 Excel 文件"))?;
    let sheet = sheet
        .map(str::to_owned)
        .or_else(|| book.sheet_names().first().cloned())
        .ok_or_else(|| invalid("Excel 没有工作表"))?;
    let range = book
        .worksheet_range(&sheet)
        .map_err(|_| invalid("找不到指定工作表"))?;
    if range.height() > ROW_LIMIT + 1 || range.width() > 300 {
        return Err(invalid("工作表超过 20,000 行或 300 列"));
    }
    let mut values = range.rows();
    let headers = values
        .next()
        .ok_or_else(|| invalid("工作表没有表头"))?
        .iter()
        .map(|cell| cell.to_string().trim().to_owned())
        .collect::<Vec<_>>();
    if headers.iter().any(|cell| cell.is_empty())
        || headers.iter().collect::<BTreeSet<_>>().len() != headers.len()
    {
        return Err(invalid("工作表第一行应为非空且不重复的列名"));
    }
    let rows = values
        .map(|row| {
            headers
                .iter()
                .zip(row)
                .map(|(key, cell)| (key.clone(), Value::String(cell.to_string())))
                .collect()
        })
        .map(Value::Object)
        .collect::<Vec<_>>();
    let input = json!({"kind":"rows","name":name,"sheet":sheet,"rows":rows});
    if input.to_string().len() > FILE_LIMIT as usize {
        return Err(invalid("工作表数据超过 4 MB 分析限制"));
    }
    Ok(input)
}

async fn analyze(runtime: String, input: Value, args: &Value) -> Result<Value> {
    let inputs = json!({"group_by": args["groupBy"].as_str(), "metric": args["metric"].as_str()});
    run_analysis(&runtime, input, inputs, 1).await
}

async fn run_analysis(
    runtime: &str,
    source: Value,
    mut inputs: Value,
    steps: usize,
) -> Result<Value> {
    inputs["source"] = source;
    let mut options = json!({"script": include_str!("analyze.py")});
    options["inputs"] = inputs;
    let manifest = CollectorManifest {
        task_id: "agent-analysis".into(),
        run_id: uuid::Uuid::new_v4().to_string(),
        adapter: "agent-python".into(),
        target: "local".into(),
        options,
    };
    let result = tokio::time::timeout(
        Duration::from_secs(35 * steps as u64),
        run_python(PathBuf::from(runtime), manifest, &Default::default()),
    )
    .await
    .map_err(|_| invalid("Python 分析超时"))?
    .map_err(|_| invalid("无法完成 Python 分析，请检查系统设置中的 Python 环境及数据格式"))?;
    result
        .into_iter()
        .find_map(|event| match event {
            CollectorEvent::PythonResult { outputs } => Some(outputs),
            _ => None,
        })
        .ok_or_else(|| invalid("Python 没有返回结果"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_columns_are_shared_only_within_one_successful_turn() {
        let sent = AtomicBool::new(false);
        let mut error = json!({"fields":[{"name":"area"}],"error":"指标不正确"});
        prepare_report_reply(&mut error, &sent);
        assert!(!sent.load(Ordering::Relaxed));
        let report = json!({"fields":[{"name":"area"}],"complete":false,"totalRows":123,
            "groups":[{"group":"东区","filterValue":"东区","sum":"123456789.10"}]});
        let mut first = report.clone();
        prepare_report_reply(&mut first, &sent);
        assert_eq!(first["fields"], report["fields"]);
        assert!(first["groups"][0].get("filterValue").is_none());
        let mut next = report.clone();
        prepare_report_reply(&mut next, &sent);
        assert!(next.get("fields").is_none());
        next["fields"] = first["fields"].clone();
        assert_eq!(next, first);
        let mut new_turn = report;
        prepare_report_reply(&mut new_turn, &AtomicBool::new(false));
        assert_eq!(new_turn, first);
    }

    #[test]
    fn listing_counts_all_matches_but_projects_only_the_page() {
        let rows = (0..1_000).map(|i| json!({"id": i})).collect::<Vec<_>>();
        let page = list_page(rows.iter(), 100, |row| {
            assert!(row["id"].as_u64().unwrap() < 100);
            row["id"].clone()
        });
        assert_eq!(page["count"], 1000);
        assert_eq!(page["items"].as_array().unwrap().len(), 100);
        assert_eq!(page["items"][99], 99);
    }
}
