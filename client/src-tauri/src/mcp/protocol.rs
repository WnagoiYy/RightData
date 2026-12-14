use super::{Business, Mcp, PORT, TOOLS};
use crate::transport::AppState;
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];
pub fn router(app: AppHandle) -> Router {
    Router::new().route("/mcp", any(handle)).with_state(app)
}
fn rpc_error(id: &Value, code: i32, message: &str) -> Response {
    Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})).into_response()
}
async fn handle(State(app): State<AppHandle>, request: Request) -> Response {
    let mcp = app.state::<Mcp>();
    let state = app.state::<AppState>();
    let headers = request.headers();
    let host = format!("127.0.0.1:{PORT}");
    if headers.get("host").and_then(|h| h.to_str().ok()) != Some(host.as_str())
        || headers
            .get("origin")
            .is_some_and(|o| o.as_bytes() != format!("http://{host}").as_bytes())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let unauthorized = || {
        (
            StatusCode::UNAUTHORIZED,
            [("WWW-Authenticate", "Bearer realm=\"RightData\"")],
        )
            .into_response()
    };
    let Some(token) = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
    else {
        return unauthorized();
    };
    let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    if !mcp
        .pair
        .lock()
        .await
        .as_ref()
        .is_some_and(|p| p.digest == digest)
    {
        return unauthorized();
    }
    let session = state.mcp_generation().await.ok();
    if headers
        .get("mcp-protocol-version")
        .is_some_and(|v| !v.to_str().is_ok_and(|s| VERSIONS.contains(&s)))
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if request.method() == Method::GET {
        use axum::response::sse::{Event, KeepAlive, Sse};
        let stream = futures_util::stream::unfold(
            (app.clone(), session),
            move |(app, previous)| async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    if !app
                        .state::<Mcp>()
                        .pair
                        .lock()
                        .await
                        .as_ref()
                        .is_some_and(|p| p.digest == digest)
                    {
                        return None;
                    }
                    let current = app.state::<AppState>().mcp_generation().await.ok();
                    if current != previous {
                        let event = Event::default().event("message").data(
                            r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#,
                        );
                        return Some((Ok::<_, std::convert::Infallible>(event), (app, current)));
                    }
                }
            },
        );
        return Sse::new(stream)
            .keep_alive(KeepAlive::default())
            .into_response();
    }
    if request.method() != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, [("Allow", "GET, POST")]).into_response();
    }
    if !headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(';').next() == Some("application/json"))
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let Ok(bytes) = to_bytes(request.into_body(), 16 * 1024 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(msg) = serde_json::from_slice::<Value>(&bytes) else {
        return rpc_error(&Value::Null, -32700, "JSON 解析失败");
    };
    let id = &msg["id"];
    let Some(method) = msg["method"].as_str().filter(|_| msg["jsonrpc"] == "2.0") else {
        return rpc_error(&Value::Null, -32600, "无效的 MCP 请求");
    };
    if msg.get("id").is_none() && method.starts_with("notifications/") {
        return StatusCode::ACCEPTED.into_response();
    }
    if !(id.is_string() || id.is_i64() || id.is_u64()) {
        return rpc_error(&Value::Null, -32600, "请求缺少有效编号");
    }
    let result = match method {
        "initialize" => {
            let version = msg
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| VERSIONS.contains(v))
                .unwrap_or(VERSIONS[0]);
            json!({"protocolVersion":version,"capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"rightdata","version":env!("CARGO_PKG_VERSION")},"instructions":"工具按当前登录用户的菜单和权限提供。按业务名称查找，自动发现编号、版本和技术参数。只在业务选择不明确时询问用户。上传使用对话附件；导出完成后把文件链接给用户。复制报表时使用 copy_report_config。对用户只说明业务结果，除非被问到才展示内部编号、版本或技术步骤。"})
        }
        "ping" => json!({}),
        "tools/list" | "tools/call" => {
            let Some(generation) = session else {
                return if method == "tools/list" {
                    Json(json!({"jsonrpc":"2.0","id":id,"result":{"tools":[]}})).into_response()
                } else {
                    rpc_error(id, -32602, "请先登录 RightData，然后重试")
                };
            };
            let tool = if method == "tools/call" {
                let name = msg.pointer("/params/name").and_then(Value::as_str);
                match TOOLS.iter().find(|t| Some(t.name.as_str()) == name) {
                    Some(t) => Some(t),
                    None => return rpc_error(id, -32602, "工具不存在或不可用"),
                }
            } else {
                None
            };
            let business = match Business::connect(&state, generation).await {
                Ok(b) => b,
                Err(e) if e.status == Some(401) || e.code == "unauthenticated" => {
                    return unauthorized();
                }
                Err(e) => return rpc_error(id, -32603, &e.message),
            };
            let resource_id = tool
                .filter(|tool| tool.path.starts_with("/resources/{id}"))
                .and_then(|_| msg.pointer("/params/arguments/id"))
                .and_then(Value::as_str);
            let access = match business
                .access(
                    tool.is_none_or(|tool| tool.uses_resource_menus()),
                    resource_id,
                )
                .await
            {
                Ok(a) => a,
                Err(e) if e.status == Some(401) => return unauthorized(),
                Err(e) if e.status == Some(403) => {
                    return if method == "tools/list" {
                        Json(json!({"jsonrpc":"2.0","id":id,"result":{"tools":[]}})).into_response()
                    } else {
                        rpc_error(id, -32602, "当前账号没有该工具的菜单权限")
                    };
                }
                Err(e) => return rpc_error(id, -32603, &e.message),
            };
            if state.mcp_generation().await.ok() != Some(generation)
                || !mcp
                    .pair
                    .lock()
                    .await
                    .as_ref()
                    .is_some_and(|p| p.digest == digest)
            {
                return unauthorized();
            }
            if let Some(tool) = tool {
                if !access.grants(tool) {
                    return rpc_error(id, -32602, "工具不存在或不可用");
                }
                let mut args = msg
                    .pointer("/params/arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if let Err(e) = tool.validate(&args) {
                    return rpc_error(id, -32602, &e.message);
                }
                if let Err(e) = business.resolve_args(tool, &mut args, &access).await {
                    return rpc_error(id, -32602, &e.message);
                }
                if let Err(e) = mcp.prepare_attachment(generation, tool, &mut args).await {
                    return rpc_error(id, -32602, &e.message);
                }
                if state.mcp_generation().await.ok() != Some(generation) {
                    return rpc_error(id, -32602, "账号已切换，请重新发起操作");
                }
                let result = match tool.path.as_str() {
                    "business/copy-report" => {
                        let _copy = mcp.copy_report.lock().await;
                        business.copy_report(&args, &state, generation).await
                    }
                    "desktop/dacp" | "desktop/dacp-status" => {
                        super::desktop::execute(&app, &state, generation, tool, &args).await
                    }
                    "desktop/list-flows"
                    | "desktop/save-flow"
                    | "desktop/delete-flow"
                    | "desktop/run-flow"
                    | "desktop/flow-runs"
                    | "desktop/create-daily-flow"
                    | "desktop/enable-flow"
                    | "desktop/transfer-flow" => {
                        super::flows::execute(&app, generation, &tool.path, &args).await
                    }
                    _ => business.execute(tool, &args, &access).await,
                };
                match result {
                    Ok(mut data) => {
                        if state.mcp_generation().await.ok() != Some(generation)
                            || !mcp
                                .pair
                                .lock()
                                .await
                                .as_ref()
                                .is_some_and(|p| p.digest == digest)
                        {
                            return unauthorized();
                        }
                        if tool.export
                            && let Some(job) = data["jobId"].as_str()
                        {
                            let title = access
                                .items
                                .iter()
                                .find(|i| i["resourceId"] == args["id"])
                                .and_then(|i| i["name"].as_str())
                                .or(args["table"].as_str())
                                .unwrap_or("数据导出");
                            mcp.queue_export(&app, generation, job, title).await;
                        }
                        let job = if tool.export {
                            data["jobId"].as_str()
                        } else if tool.name == "get_job" {
                            args["id"].as_str()
                        } else {
                            None
                        };
                        let mut file = None;
                        if let Some(job) = job {
                            let deadline = tokio::time::Instant::now()
                                + std::time::Duration::from_secs(if tool.export { 8 } else { 0 });
                            loop {
                                file = mcp.artifact(generation, job).await;
                                if file.is_some() || tokio::time::Instant::now() >= deadline {
                                    break;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                            }
                            if state.mcp_generation().await.ok() != Some(generation)
                                || !mcp
                                    .pair
                                    .lock()
                                    .await
                                    .as_ref()
                                    .is_some_and(|p| p.digest == digest)
                            {
                                return unauthorized();
                            }
                        }
                        if tool.name == "read_feedback_attachment" {
                            let encoded = data["data"].as_str().unwrap_or_default();
                            let mime = if encoded.starts_with("iVBORw0KGgo") {
                                Some("image/png")
                            } else if encoded.starts_with("/9j/") {
                                Some("image/jpeg")
                            } else {
                                None
                            };
                            match mime {
                                Some(kind) => json!({"content":[{"type":"image","data":encoded,"mimeType":kind}],"isError":false}),
                                None => json!({"content":[{"type":"text","text":data.to_string()}],"isError":false}),
                            }
                        } else if let Some(mut link) = file {
                            data["filePath"] = link
                                .as_object_mut()
                                .unwrap()
                                .remove("path")
                                .unwrap_or_default();
                            data["fileUri"] = link["uri"].clone();
                            json!({"content":[{"type":"text","text":data.to_string()},link],"isError":false})
                        } else {
                            if tool.export {
                                data["nextStep"] =
                                    json!("使用 get_job 等待文件就绪，再将文件链接交给用户");
                            }
                            json!({"content":[{"type":"text","text":data.to_string()}],"isError":false})
                        }
                    }
                    Err(e) => json!({"content":[{"type":"text","text":e.message}],"isError":true}),
                }
            } else {
                let mut tools = Vec::new();
                let inbox = mcp.inbox(generation);
                for tool in TOOLS.iter().filter(|t| access.grants(t)) {
                    let mut definition = tool.definition();
                    if tool.upload.is_some() {
                        if tokio::fs::create_dir_all(&inbox).await.is_err() {
                            return rpc_error(id, -32603, "无法创建附件交接目录");
                        }
                        definition["inputSchema"]["properties"]["attachment"]["description"] = json!(
                            format!(
                                "对话附件的文件名。请用客户端文件工具将用户选中的附件复制到 {}，再传入文件名。也可直接传文件内容。",
                                inbox.display()
                            )
                        );
                    }
                    tools.push(definition);
                }
                json!({"tools":tools})
            }
        }
        _ => return rpc_error(id, -32601, "未知 MCP 方法"),
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}
