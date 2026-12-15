mod business;
mod catalog;
mod desktop;
mod flows;
mod protocol;
pub(crate) mod transfer;
mod workbook;

use self::business::Business;
use self::catalog::TOOLS;
use crate::dacp::require_main;
use crate::error::{Result, TransportError};
use crate::transport::AppState;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use tauri::Manager;
use tauri::{AppHandle, Emitter, State, Webview};
use tokio::sync::Mutex;

const PORT: u16 = 39281;

pub struct Mcp {
    root: PathBuf,
    port: u16,
    instance: uuid::Uuid,
    listening: Mutex<bool>,
    exports: Mutex<ExportQueue>,
    copy_report: Mutex<()>,
}
#[derive(Default)]
struct ExportQueue {
    generation: Option<u64>,
    seen: HashSet<String>,
    pending: Vec<Export>,
    files: HashMap<String, Value>,
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    job_id: String,
    generation: u64,
    name: String,
}
impl Mcp {
    pub fn new(root: PathBuf) -> Self {
        // Old versions persisted a separate pairing secret. It is no longer used.
        let legacy = root.join("mcp.enc");
        if let Err(error) = std::fs::remove_file(legacy)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            eprintln!("MCP: 无法清理旧版连接凭证 ({})", error.kind());
        }
        #[cfg(debug_assertions)]
        let port = std::env::var("RIGHTDATA_TEST_MCP_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0 && std::env::var_os("RIGHTDATA_CLIENT_DATA_DIR").is_some())
            .unwrap_or(PORT);
        #[cfg(not(debug_assertions))]
        let port = PORT;
        Self {
            root,
            port,
            instance: uuid::Uuid::new_v4(),
            listening: Default::default(),
            exports: Default::default(),
            copy_report: Default::default(),
        }
    }

    pub async fn listen(app: AppHandle) -> Result<()> {
        let mcp = app.state::<Self>();
        let mut listening = mcp.listening.lock().await;
        if *listening {
            return Ok(());
        }
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", mcp.port))
            .await
            .map_err(|_| {
                TransportError::storage(format!("无法监听 MCP 端口 {}，请检查端口占用", mcp.port))
            })?;
        *listening = true;
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, protocol::router(handle.clone())).await;
            *handle.state::<Self>().listening.lock().await = false;
        });
        Ok(())
    }

    async fn queue_export(&self, app: &AppHandle, generation: u64, job_id: &str, name: &str) {
        let mut queue = self.exports.lock().await;
        if queue.generation != Some(generation) {
            *queue = ExportQueue {
                generation: Some(generation),
                ..Default::default()
            };
        }
        if queue.seen.insert(job_id.to_owned()) {
            queue.pending.push(Export {
                job_id: job_id.to_owned(),
                generation,
                name: name.to_owned(),
            });
        }
        let _ = app.emit_to("main", "mcp-export-ready", ());
    }
}
#[tauri::command]
pub async fn mcp_exports(
    window: Webview,
    state: State<'_, AppState>,
    mcp: State<'_, Mcp>,
    completed: Option<String>,
) -> Result<Vec<Export>> {
    require_main(&window)?;
    let generation = state.mcp_generation().await?;
    let mut queue = mcp.exports.lock().await;
    Ok(if queue.generation == Some(generation) {
        if let Some(id) = completed {
            queue.pending.retain(|item| item.job_id != id);
        }
        queue.pending.clone()
    } else {
        Vec::new()
    })
}
#[tauri::command]
pub async fn mcp_status(
    app: AppHandle,
    window: Webview,
    state: State<'_, AppState>,
    mcp: State<'_, Mcp>,
) -> Result<Value> {
    require_main(&window)?;
    let generation = state.mcp_generation().await?;
    let access = Business::connect(&state, generation)
        .await?
        .access(true, None)
        .await?;
    if generation != state.mcp_generation().await? {
        return Err(TransportError::validation("session_changed", "登录已变化"));
    }
    Mcp::listen(app).await?;
    let tools: Vec<_> = TOOLS
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name, "title": tool.title, "group": tool.group,
                "description": tool.description, "allowed": access.grants(tool)
            })
        })
        .collect();
    Ok(json!({"url":format!("http://127.0.0.1:{}/mcp", mcp.port),"tools":tools}))
}
