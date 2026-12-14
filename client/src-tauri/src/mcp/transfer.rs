use super::catalog::{Tool, invalid};
use super::{ExportQueue, Mcp};
use crate::{
    dacp::require_main,
    error::{Result, TransportError},
    transport::AppState,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tauri::{State, Webview};
use tokio::io::AsyncReadExt;

const MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
fn io_error(_: std::io::Error) -> TransportError {
    TransportError::storage("无法读写本机 MCP 交接目录")
}

impl Mcp {
    pub(super) fn inbox(&self, generation: u64) -> PathBuf {
        self.root
            .join("mcp-files")
            .join(self.instance.to_string())
            .join(generation.to_string())
            .join("inbox")
    }
    pub(super) async fn prepare_attachment(
        &self,
        generation: u64,
        tool: &Tool,
        args: &mut Value,
    ) -> Result<()> {
        let Some(kind) = tool.upload.as_deref() else {
            return Ok(());
        };
        let key = if kind == "csv" {
            "csv"
        } else {
            "contentBase64"
        };
        let attachment = args.as_object_mut().and_then(|o| o.remove("attachment"));
        if attachment.is_some() == args.get(key).is_some() {
            return Err(invalid("请选择一个会话附件或提供文件内容"));
        }
        if let Some(attachment) = attachment {
            let name = attachment.as_str().ok_or_else(|| invalid("附件名无效"))?;
            if name.is_empty()
                || name.starts_with('.')
                || name.ends_with(['.', ' '])
                || name.contains(['/', '\\', ':'])
                || name.chars().any(char::is_control)
                || Path::new(name).file_name().and_then(|s| s.to_str()) != Some(name)
            {
                return Err(invalid("只接受交接目录内的附件文件名"));
            }
            let inbox = self.inbox(generation);
            let path = inbox.join(name);
            let metadata = tokio::fs::symlink_metadata(&path)
                .await
                .map_err(|_| invalid("请先将对话中的附件复制到工具所示交接目录"))?;
            if !metadata.is_file()
                || tokio::fs::canonicalize(&path)
                    .await
                    .map_err(io_error)?
                    .parent()
                    != Some(
                        tokio::fs::canonicalize(&inbox)
                            .await
                            .map_err(io_error)?
                            .as_path(),
                    )
            {
                return Err(invalid("请选择交接目录内的普通文件"));
            }
            const MAX: u64 = 32 * 1024 * 1024;
            if metadata.len() > MAX {
                return Err(invalid("附件最大支持 32 MiB"));
            }
            let mut bytes = Vec::new();
            tokio::fs::File::open(&path)
                .await
                .map_err(io_error)?
                .take(MAX + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(io_error)?;
            if bytes.len() as u64 > MAX {
                return Err(invalid("附件最大支持 32 MiB"));
            }
            args[key] = json!(if kind == "csv" {
                String::from_utf8(bytes).map_err(|_| invalid("CSV 附件必须使用 UTF-8 编码"))?
            } else {
                STANDARD.encode(bytes)
            });
            if matches!(kind, "file" | "screen") && args.get("name").is_none() {
                args["name"] = json!(name);
            }
        }
        if matches!(kind, "file" | "screen")
            && args["name"].as_str().is_none_or(|n| n.trim().is_empty())
        {
            return Err(invalid("缺少附件文件名"));
        }
        Ok(())
    }
    pub(super) async fn artifact(&self, generation: u64, job: &str) -> Option<Value> {
        let queue = self.exports.lock().await;
        if queue.generation == Some(generation) {
            queue.files.get(job).cloned()
        } else {
            None
        }
    }
}
fn pending<'a>(queue: &'a ExportQueue, generation: u64, job: &str) -> Result<&'a super::Export> {
    queue
        .pending
        .iter()
        .find(|e| e.generation == generation && e.job_id == job)
        .ok_or_else(|| invalid("导出任务已结束或账号已切换"))
}
#[tauri::command]
pub async fn mcp_save_export(
    window: Webview,
    state: State<'_, AppState>,
    mcp: State<'_, Mcp>,
    job_id: String,
    generation: u64,
    bytes: Vec<u8>,
) -> Result<()> {
    require_main(&window)?;
    if state.mcp_generation().await? != generation {
        return Err(invalid("登录已变化"));
    }
    let name = pending(&*mcp.exports.lock().await, generation, &job_id)?
        .name
        .clone();
    let safe: String = name
        .chars()
        .take(80)
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let name = format!("报表-{}.xlsx", safe.trim());
    let dir = mcp
        .root
        .join("mcp-files")
        .join("exports")
        .join(uuid::Uuid::new_v4().to_string());
    tokio::fs::create_dir_all(&dir).await.map_err(io_error)?;
    let path = dir.join(&name);
    tokio::fs::write(&path, bytes).await.map_err(io_error)?;
    let uri = url::Url::from_file_path(&path).map_err(|_| invalid("无法生成文件链接"))?;
    let mut queue = mcp.exports.lock().await;
    if state.mcp_generation().await.ok() != Some(generation)
        || pending(&queue, generation, &job_id).is_err()
    {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(invalid("登录已变化"));
    }
    queue.files.insert(
        job_id,
        json!({"type":"resource_link","uri":uri.as_str(),"name":name,"mimeType":MIME,"path":path}),
    );
    Ok(())
}
