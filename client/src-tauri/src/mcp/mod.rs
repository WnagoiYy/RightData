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
use crate::storage::Storage;
use crate::transport::AppState;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngCore;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use tauri::Manager;
use tauri::{AppHandle, Emitter, State, Webview};
use tokio::sync::{Mutex, oneshot};

const PORT: u16 = 39281;
const URL: &str = "http://127.0.0.1:39281/mcp";

struct Pair {
    digest: [u8; 32],
    stop: oneshot::Sender<()>,
}
pub struct Mcp {
    root: PathBuf,
    storage: Storage,
    instance: uuid::Uuid,
    pair: Mutex<Option<Pair>>,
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
    pub fn new(root: PathBuf) -> Result<Self> {
        Ok(Self {
            storage: Storage::new(root.clone())?,
            root,
            instance: uuid::Uuid::new_v4(),
            pair: Default::default(),
            exports: Default::default(),
            copy_report: Default::default(),
        })
    }
    fn saved(&self) -> Result<Option<zeroize::Zeroizing<String>>> {
        Ok(self
            .storage
            .load_app_secret("mcp.enc", b"rightdata/mcp-client/v1")?
            .filter(|s| !s.is_empty()))
    }
    async fn listen(&self, app: AppHandle, guard: &mut Option<Pair>, token: &str) -> Result<()> {
        if guard.is_some() {
            return Ok(());
        }
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", PORT))
            .await
            .map_err(|_| TransportError::storage("无法监听 MCP 端口 39281，请检查端口占用"))?;
        let (stop, done) = oneshot::channel();
        *guard = Some(Pair {
            digest: Sha256::digest(token.as_bytes()).into(),
            stop,
        });
        tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, protocol::router(app))
                .with_graceful_shutdown(async {
                    let _ = done.await;
                })
                .await;
        });
        Ok(())
    }
    pub async fn restore(app: AppHandle) -> Result<()> {
        let mcp = app.state::<Self>();
        let mut guard = mcp.pair.lock().await;
        if let Some(token) = mcp.saved()? {
            mcp.listen(app.clone(), &mut guard, &token).await?;
        }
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
    let paired = mcp.pair.lock().await.is_some();
    let tools:Vec<_>=TOOLS.iter().map(|tool| json!({"name":tool.name,"title":tool.title,"group":tool.group,"description":tool.description,"allowed":access.grants(tool)})).collect();
    Ok(json!({"url":URL,"paired":paired,"tools":tools}))
}
#[tauri::command]
pub async fn mcp_pair(
    window: Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    mcp: State<'_, Mcp>,
) -> Result<Value> {
    require_main(&window)?;
    let generation = state.mcp_generation().await?;
    Business::connect(&state, generation)
        .await?
        .access(false, None)
        .await?;
    let mut guard = mcp.pair.lock().await;
    if generation != state.mcp_generation().await? {
        return Err(TransportError::validation("session_changed", "登录已变化"));
    }
    let token = match mcp.saved()? {
        Some(token) => token,
        None => {
            let mut bytes = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut bytes);
            let token = zeroize::Zeroizing::new(URL_SAFE_NO_PAD.encode(bytes));
            mcp.storage
                .save_app_secret("mcp.enc", b"rightdata/mcp-client/v1", &token)?;
            token
        }
    };
    mcp.listen(app, &mut guard, &token).await?;
    Ok(
        json!({"mcpServers":{"rightdata":{"type":"streamableHttp","url":URL,"headers":{"Authorization":format!("Bearer {}",token.as_str())}}}}),
    )
}
#[tauri::command]
pub async fn mcp_revoke(window: Webview, mcp: State<'_, Mcp>) -> Result<()> {
    require_main(&window)?;
    let mut guard = mcp.pair.lock().await;
    mcp.storage
        .save_app_secret("mcp.enc", b"rightdata/mcp-client/v1", "")?;
    if let Some(pair) = guard.take() {
        let _ = pair.stop.send(());
    }
    Ok(())
}
