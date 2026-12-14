use super::{Activity, ActivityStatus, Event, Page, RunGuard, invalid};
use crate::{error::Result, transport::AppState};
use rig::{completion::ToolDefinition, tool::Tool};
use rmcp::{
    RoleClient, ServiceExt,
    model::CallToolRequestParam,
    service::{RunningService, ServerSink},
    transport::StreamableHttpClientTransport,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager, ipc::Channel};
use tokio::sync::oneshot;

// Per model turn, keep at most the last page call. Only deterministic failures
// marked by the page participate. A changed argument or intervening tool resets it.
#[derive(Default)]
pub(super) struct RepeatedFailures {
    call: Option<rig::message::ToolFunction>,
    reason: Option<String>,
    repeated: bool,
}

impl RepeatedFailures {
    pub fn before(&mut self, call: rig::message::ToolFunction) -> Option<String> {
        if !matches!(
            call.name.as_str(),
            "inspect_workflow"
                | "find_workflow_target"
                | "draft_workflow"
                | "prefill_user"
                | "test_workflow"
        ) {
            *self = Self::default();
        } else if self.call.as_ref() != Some(&call) {
            *self = Self {
                call: Some(call),
                ..Self::default()
            };
        } else if self.repeated {
            return self.reason.take();
        }
        None
    }

    pub fn after(&mut self, text: &str) {
        if self.call.is_none() {
            return;
        }
        #[derive(Deserialize)]
        struct Failure {
            ok: bool,
            retryable: bool,
            message: String,
        }
        match serde_json::from_str::<Failure>(text) {
            Ok(failure) if !failure.ok && !failure.retryable => {
                self.repeated = self.reason.as_ref() == Some(&failure.message);
                self.reason = Some(failure.message);
            }
            _ => *self = Self::default(),
        }
    }
}

#[derive(Clone)]
pub(super) struct Bridge {
    pub app: AppHandle,
    pub generation: u64,
    pub guard: Arc<RunGuard>,
    pub progress: Channel<Event>,
}

impl Bridge {
    pub(super) fn send_text(&self, answer: &str, sent: &mut usize) -> Result<()> {
        if *sent < answer.len() {
            self.progress
                .send(Event::Delta {
                    text: answer[*sent..].to_owned(),
                })
                .map_err(|_| invalid("聊天窗口已关闭"))?;
            *sent = answer.len();
        }
        Ok(())
    }

    pub(super) fn start_activity(&self, label: &str) -> uuid::Uuid {
        let activity = Activity {
            id: uuid::Uuid::new_v4(),
            label: label.to_owned(),
            status: ActivityStatus::Running,
            detail: None,
            report: None,
        };
        if let Ok(mut items) = self.guard.activities.lock() {
            items.push(activity.clone());
        }
        let id = activity.id;
        let _ = self.progress.send(Event::Activity { activity });
        id
    }

    pub(super) fn finish_activity(
        &self,
        id: uuid::Uuid,
        detail: std::result::Result<String, String>,
        report: Option<Value>,
    ) {
        let Ok(mut items) = self.guard.activities.lock() else {
            return;
        };
        if let Some(activity) = items.iter_mut().find(|activity| activity.id == id) {
            let (status, detail) = match detail {
                Ok(message) => (ActivityStatus::Succeeded, message),
                Err(message) => (ActivityStatus::Failed, message),
            };
            activity.status = status;
            activity.detail = (!detail.is_empty()).then_some(detail);
            activity.report = report;
            let _ = self.progress.send(Event::Activity {
                activity: activity.clone(),
            });
        }
    }
    pub async fn check(&self) -> Result<()> {
        if self.app.state::<AppState>().mcp_generation().await? != self.generation {
            return Err(invalid("登录会话已切换"));
        }
        Ok(())
    }

    async fn page_action(
        &self,
        name: String,
        args: Value,
        page: &str,
        label: &str,
        approve: bool,
    ) -> Result<Value> {
        let step = self.start_activity(label);
        let result = self.ask(name, args, Some(page), approve).await;
        let detail = match &result {
            Ok(value) if value["ok"] == true => {
                Ok(value["message"].as_str().unwrap_or_default().to_owned())
            }
            Ok(value) => Err(value["message"]
                .as_str()
                .unwrap_or("页面操作未完成")
                .to_owned()),
            Err(error) => Err(error.message.clone()),
        };
        self.finish_activity(step, detail, None);
        result
    }

    async fn ask(
        &self,
        name: String,
        args: Value,
        page: Option<&str>,
        approve: bool,
    ) -> Result<Value> {
        self.check().await?;
        let menus = super::data::ensure_access(&self.app.state::<AppState>()).await?;
        if page.is_some_and(|page| !super::data::has_page(&menus, page)) {
            return Err(invalid("当前账号没有该页面的操作权限"));
        }
        self.check().await?;
        let id = uuid::Uuid::new_v4();
        let (send, reply) = oneshot::channel();
        let unavailable = || invalid("Agent 操作已结束");
        self.guard
            .runs
            .0
            .lock()
            .map_err(|_| unavailable())?
            .get_mut(&self.guard.scope)
            .filter(|r| r.id == self.guard.id && r.cancel.is_some())
            .ok_or_else(unavailable)?
            .pending
            .insert(id, send);
        self.progress
            .send(Event::Tool {
                id,
                name,
                args,
                approve,
            })
            .map_err(|_| unavailable())?;
        let reply = tokio::time::timeout(Duration::from_secs(120), reply).await;
        if let Ok(mut runs) = self.guard.runs.0.lock()
            && let Some(run) = runs
                .get_mut(&self.guard.scope)
                .filter(|run| run.id == self.guard.id)
        {
            run.pending.remove(&id);
        }
        self.check().await?;
        reply
            .map_err(|_| invalid("等待页面操作超时"))?
            .map_err(|_| unavailable())
    }
}

pub(super) struct PageTool {
    route: String,
    bridge: Bridge,
    used: std::sync::atomic::AtomicBool,
}

impl PageTool {
    pub fn new(page: &Page, bridge: Bridge) -> Option<Self> {
        (matches!(page.route.as_str(), "collector" | "users")
            && page.details["actionsAvailable"] == true)
            .then(|| Self {
                route: page.route.clone(),
                bridge,
                used: false.into(),
            })
    }
}

impl Tool for PageTool {
    const NAME: &'static str = "rightdata_page";
    type Error = crate::error::TransportError;
    type Args = Value;
    type Output = Value;

    fn name(&self) -> String {
        if self.route == "collector" {
            "draft_workflow"
        } else {
            "prefill_user"
        }
        .into()
    }

    async fn definition(&self, _: String) -> ToolDefinition {
        let (description, parameters) = if self.route == "collector" {
            (
                "新建单链按顺序传业务节点，自动补起止和连线。分支提交完整 nodes、edges，写入限一个上游。局部修改沿用节点 ID，省略 edges。",
                json!({"type":"object","required":["nodes"],"properties":{
                    "name":{"type":"string"},
                    "dacp":{"type":"object","description":"只填用户明确给出或查到的现有集市连接；省略则保留当前设置","properties":{"dsName":{"type":"string"},"dsSchema":{"type":"string"},"env":{"type":"string","enum":["prod","dev"]},"runEnv":{"type":"string","enum":["METADB","METADBS"]},"teamName":{"type":"string"},"queueName":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":1000000,"default":100000}},"additionalProperties":false},
                    "nodes":{"type":"array","items":{"type":"object","required":["id","kind"],"properties":{"id":{"type":"string"},"kind":{"type":"string","enum":["start","end","source","system-source","spreadsheet-source","text-source","json-source","condition","merge-rows","write","comment","sql","excel","excel-write","python","report-analysis"]},"label":{"type":"string"},"config":{"type":"object","description":"本机 sql: databaseType=sqlite 或 duckdb、databasePath、sql。集市 source: sql。system-source: connectionId 取 dataConnections.id，填 table 或 mode=sql、sql。文件源: path 可含 ${taskid}，选填 sheet、headerRow、delimiter、jsonPath。python: 下载 JSON 填 url、可选 jsonPath，或 script 和 inputs=[{name,source:{{节点ID.变量}}}]、outputs=[{name:rows,type:Array}]。SQL、脚本和路径可用流程账期。write: 复用 writeConfig，rollupCheck 同测试 check 去掉 nodeId。excel-write: outputPath、可选 sheet，默认不覆盖。"}}}},
                    "edges":{"type":"array","items":{"type":"object","required":["source","target"],"properties":{"source":{"type":"string"},"target":{"type":"string"}}}}
                }}),
            )
        } else {
            (
                "预填新建用户表单。用户本人填写初始密码并提交。角色用明确的名称，未指定时省略；只传用户提供的资料。",
                json!({"type":"object","properties":{
                 "username":{"type":"string"},"displayName":{"type":"string"},"company":{"type":"string"},
                 "department":{"type":"string"},"section":{"type":"string"},"position":{"type":"string"},
                 "email":{"type":"string"},"phone":{"type":"string"},"roleNames":{"type":"array","items":{"type":"string"}}
             },"additionalProperties":false}),
            )
        };
        ToolDefinition {
            name: self.name(),
            description: description.into(),
            parameters,
        }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        use std::sync::atomic::Ordering;
        if self.route != "collector" && self.used.swap(true, Ordering::AcqRel) {
            return Ok(json!({"ok":false,"message":"本轮已提交一个页面操作"}));
        }
        if args.to_string().len() > 128_000 {
            return Err(invalid("页面改动超出长度限制"));
        }
        let label = if self.route == "collector" {
            "生成流程草稿"
        } else {
            "预填用户表单"
        };
        let result = self
            .bridge
            .page_action(self.name(), args, &self.route, label, false)
            .await?;
        if result["ok"] == false {
            self.used.store(false, Ordering::Release);
        }
        Ok(result)
    }
}

pub(super) struct WorkflowTool {
    pub bridge: Bridge,
    pub action: WorkflowAction,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum WorkflowAction {
    Inspect,
    FindTarget,
    Test,
    Save,
}

impl Tool for WorkflowTool {
    const NAME: &'static str = "rightdata_workflow";
    type Error = crate::error::TransportError;
    type Args = Value;
    type Output = Value;

    fn name(&self) -> String {
        match self.action {
            WorkflowAction::Inspect => "inspect_workflow",
            WorkflowAction::FindTarget => "find_workflow_target",
            WorkflowAction::Test => "test_workflow",
            WorkflowAction::Save => "save_workflow",
        }
        .into()
    }

    async fn definition(&self, _: String) -> ToolDefinition {
        let (description, properties) = if self.action == WorkflowAction::Save {
            ("请求确认后保存当前画布，等待结果。", json!({}))
        } else if self.action == WorkflowAction::Inspect {
            (
                "仅查用户指定的已保存流程或模板的集市配置。查表用 find_workflow_target。",
                json!({"flowId":{"type":"string"},"flowName":{"type":"string"},"scope":{"type":"string","enum":["local","cloud"]}}),
            )
        } else if self.action == WorkflowAction::FindTarget {
            (
                "核对业务目标表。『连接 / 表名』分别填 connection 和 table。仅 complete=true 且唯一匹配时复制 writeConfig 到写入节点。",
                json!({"table":{"type":"string"},"connection":{"type":"string"}}),
            )
        } else {
            (
                "只读实测。昨天用 datePreset=yesterday。probeDacp 仅探测集市。nodeIds 只填查询、合并或判断节点，自动包含依赖。check 逐节点核对，nodeId 可限定一个。field/value 定位合计，sumFields 校验整数和。仅多口径用另一列 groupBy 和 expectedGroups。",
                json!({"date":{"type":"string"},"datePreset":{"type":"string","enum":["yesterday"]},"nodeIds":{"type":"array","items":{"type":"string"}},"probeDacp":{"type":"boolean"},
                "check":{"type":"object","required":["field","value"],"properties":{"field":{"type":"string"},"value":{"type":["number","string","boolean"]},"nodeId":{"type":"string"},"groupBy":{"type":"string"},"expectedGroups":{"type":"array","items":{"type":"string"}},"sumFields":{"type":"array","items":{"type":"string"}}},"additionalProperties":false}}),
            )
        };
        let mut parameters =
            json!({"type":"object","properties":properties,"additionalProperties":false});
        if self.action == WorkflowAction::FindTarget {
            parameters["required"] = json!(["table"]);
        }
        ToolDefinition {
            name: self.name(),
            description: description.into(),
            parameters,
        }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        if args.to_string().len() > 6000 {
            return Err(invalid("流程操作参数过长"));
        }
        let label = match self.action {
            WorkflowAction::Save => "保存流程",
            WorkflowAction::Test => "测试流程",
            WorkflowAction::Inspect => "查找流程配置",
            WorkflowAction::FindTarget => "核对目标表",
        };
        self.bridge
            .page_action(
                self.name(),
                args,
                "collector",
                label,
                self.action == WorkflowAction::Save,
            )
            .await
    }
}

pub(super) struct QuestionTool(pub Bridge);

impl Tool for QuestionTool {
    const NAME: &'static str = "ask_user";
    type Error = crate::error::TransportError;
    type Args = Value;
    type Output = Value;

    async fn definition(&self, _: String) -> ToolDefinition {
        ToolDefinition { name: Self::NAME.into(), description: "当继续任务需要用户补充信息或作出选择时，用简短中文提问。本轮结束并保存问题，用户可以稍后在同一个聊天里回答。调用时停止其他操作。".into(),
            parameters: json!({"type":"object","required":["question"],"properties":{"question":{"type":"string"}},"additionalProperties":false}) }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        self.0.check().await?;
        let question = args["question"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.chars().count() <= 600)
            .ok_or_else(|| invalid("请输入简短的问题"))?;
        let sender = self
            .0
            .guard
            .question
            .lock()
            .map_err(|_| invalid("无法保存待确认问题"))?
            .take()
            .ok_or_else(|| invalid("本轮已经提出问题"))?;
        let _ = sender.send(question.to_string());
        Ok(json!({"waiting":true}))
    }
}

pub(super) async fn skills(directory: &Path) -> Result<Vec<String>> {
    let mut entries = tokio::fs::read_dir(directory.join("skills"))
        .await
        .map_err(|_| invalid("无法读取技能目录"))?;
    let mut names = Vec::new();
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| invalid("无法读取技能目录"))?
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if valid_name(&name)
            && entry.file_type().await.is_ok_and(|kind| kind.is_dir())
            && tokio::fs::symlink_metadata(entry.path().join("SKILL.md"))
                .await
                .is_ok_and(|m| m.is_file())
        {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub(super) async fn load_skill(directory: &Path, name: Option<&str>) -> Result<String> {
    let Some(name) = name else {
        return Ok(String::new());
    };
    if !skills(directory).await?.iter().any(|item| item == name) {
        return Err(invalid("找不到所选技能"));
    }
    let path = directory.join("skills").join(name).join("SKILL.md");
    let root = tokio::fs::canonicalize(directory.join("skills"))
        .await
        .map_err(|_| invalid("无法读取技能"))?;
    let path = tokio::fs::canonicalize(path)
        .await
        .map_err(|_| invalid("无法读取技能"))?;
    if !path.starts_with(root) {
        return Err(invalid("技能文件必须位于本机技能目录内"));
    }
    let text = read_limited(&path, 64 * 1024)
        .await?
        .ok_or_else(|| invalid("无法读取技能"))?;
    Ok(format!("用户为本轮选择的技能 {name}：\n{text}"))
}

#[derive(Deserialize)]
pub(super) struct McpConfig {
    url: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
}

pub(super) async fn mcp_catalog(directory: &Path) -> Result<BTreeMap<String, McpConfig>> {
    #[derive(Deserialize)]
    struct File {
        #[serde(rename = "mcpServers")]
        servers: BTreeMap<String, McpConfig>,
    }
    match read_limited(&directory.join("mcp.json"), 64 * 1024).await? {
        Some(text) => serde_json::from_str::<File>(&text)
            .map(|file| file.servers)
            .map_err(|_| invalid("mcp.json 格式无效")),
        None => Ok(BTreeMap::new()),
    }
}

async fn read_limited(path: &Path, limit: usize) -> Result<Option<String>> {
    use tokio::io::AsyncReadExt;
    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid("无法读取 Agent 配置文件")),
    };
    let mut content = String::new();
    file.take((limit + 1) as u64)
        .read_to_string(&mut content)
        .await
        .map_err(|_| invalid("无法读取 Agent 配置文件"))?;
    if content.len() > limit {
        return Err(invalid("Agent 配置文件过长"));
    }
    Ok(Some(content))
}

pub(super) struct ExternalMcp {
    _service: RunningService<RoleClient, ()>,
    pub tools: Vec<ExternalTool>,
}

pub(super) async fn connect_mcp(
    directory: &Path,
    name: Option<&str>,
    bridge: &Bridge,
) -> Result<Option<ExternalMcp>> {
    let Some(name) = name else {
        return Ok(None);
    };
    let mut catalog = mcp_catalog(directory).await?;
    let config = catalog
        .remove(name)
        .ok_or_else(|| invalid("所选 MCP 服务不存在"))?;
    let url = url::Url::parse(&config.url).map_err(|_| invalid("MCP 地址无效"))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid("MCP 地址需要使用 HTTPS 或本机 HTTP"));
    }
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in config.headers {
        if !name.eq_ignore_ascii_case("authorization") {
            continue;
        }
        headers.insert(
            reqwest::header::AUTHORIZATION,
            value.parse().map_err(|_| invalid("MCP 认证头无效"))?,
        );
    }
    let http = reqwest::Client::builder()
        .default_headers(headers)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| invalid("无法创建 MCP 连接"))?;
    let transport = StreamableHttpClientTransport::with_client(
        http,
        rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig::with_uri(
            config.url,
        ),
    );
    let service = tokio::time::timeout(Duration::from_secs(20), ().serve(transport))
        .await
        .map_err(|_| invalid("连接 MCP 服务超时"))?
        .map_err(|_| invalid("无法连接 MCP 服务"))?;
    let definitions = tokio::time::timeout(Duration::from_secs(20), service.list_all_tools())
        .await
        .map_err(|_| invalid("读取 MCP 工具超时"))?
        .map_err(|_| invalid("无法读取 MCP 工具"))?;
    let tools = definitions
        .into_iter()
        .take(32)
        .enumerate()
        .map(|(index, tool)| ExternalTool {
            definition: ToolDefinition {
                name: format!("mcp_tool_{}", index + 1),
                description: format!(
                    "{} / {}。{}",
                    name,
                    tool.name,
                    tool.description.as_deref().unwrap_or_default()
                ),
                parameters: Value::Object((*tool.input_schema).clone()),
            },
            actual_name: tool.name.into_owned(),
            server_name: name.to_owned(),
            peer: service.peer().clone(),
            bridge: bridge.clone(),
        })
        .collect();
    Ok(Some(ExternalMcp {
        _service: service,
        tools,
    }))
}

#[derive(Clone)]
pub(super) struct ExternalTool {
    definition: ToolDefinition,
    actual_name: String,
    server_name: String,
    peer: ServerSink,
    bridge: Bridge,
}

impl Tool for ExternalTool {
    const NAME: &'static str = "external_mcp";
    type Error = crate::error::TransportError;
    type Args = serde_json::Map<String, Value>;
    type Output = Value;

    fn name(&self) -> String {
        self.definition.name.clone()
    }

    async fn definition(&self, _: String) -> ToolDefinition {
        self.definition.clone()
    }

    async fn call(&self, args: Self::Args) -> Result<Value> {
        let approved = self
            .bridge
            .ask(
                format!("{} / {}", self.server_name, self.actual_name),
                Value::Object(args.clone()),
                None,
                true,
            )
            .await?;
        if approved["approved"] != true {
            return Ok(json!({"ok":false,"message":"用户未授权本次调用"}));
        }
        let result = tokio::time::timeout(
            Duration::from_secs(45),
            self.peer.call_tool(CallToolRequestParam {
                name: self.actual_name.clone().into(),
                arguments: Some(args),
            }),
        )
        .await
        .map_err(|_| invalid("MCP 工具超时"))?
        .map_err(|_| invalid("MCP 工具调用失败"))?;
        let value = serde_json::to_value(result).map_err(|_| invalid("MCP 工具返回无效"))?;
        if value.to_string().len() > 48_000 {
            return Err(invalid("MCP 返回内容过长，请缩小查询范围"));
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rig::message::ToolFunction;

    fn call(name: &str, args: Value) -> ToolFunction {
        ToolFunction {
            name: name.into(),
            arguments: args,
        }
    }

    #[test]
    fn blocks_only_identical_non_retryable_failures() {
        let mut guard = RepeatedFailures::default();
        let args = json!({"flowName":"月报","scope":"local"});
        let lookup = || call("inspect_workflow", args.clone());
        let failed = r#"{"ok":false,"retryable":false,"message":"找不到模板"}"#;
        for _ in 0..2 {
            assert!(guard.before(lookup()).is_none());
            guard.after(failed);
        }
        assert_eq!(
            guard
                .before(call(
                    "inspect_workflow",
                    json!({"scope":"local","flowName":"月报"})
                ))
                .as_deref(),
            Some("找不到模板")
        );
        for different in [
            call(
                "inspect_workflow",
                json!({"flowName":"月报","scope":"cloud"}),
            ),
            call("draft_workflow", args.clone()),
            call("list_my_menus", json!({})),
        ] {
            let mut guard = RepeatedFailures::default();
            for _ in 0..2 {
                assert!(guard.before(lookup()).is_none());
                guard.after(failed);
            }
            assert!(guard.before(different).is_none());
            guard.after(failed);
            assert!(guard.before(lookup()).is_none());
        }
    }

    #[test]
    fn success_retryable_error_and_approval_never_trigger_a_false_stop() {
        for (tool, output) in [
            ("inspect_workflow", r#"{"ok":true,"message":"已找到"}"#),
            ("test_workflow", r#"{"ok":false,"message":"连接超时"}"#),
            (
                "draft_workflow",
                r#"{"ok":false,"message":"服务繁忙","retryable":true}"#,
            ),
            (
                "save_workflow",
                r#"{"ok":false,"message":"未确认","retryable":false}"#,
            ),
            (
                "mcp_tool_1",
                r#"{"ok":false,"message":"外部错误","retryable":false}"#,
            ),
        ] {
            let mut guard = RepeatedFailures::default();
            for _ in 0..4 {
                assert!(guard.before(call(tool, json!({}))).is_none());
                guard.after(output);
            }
        }
    }
}
