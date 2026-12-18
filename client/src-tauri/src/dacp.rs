use crate::error::{ErrorKind, Result, TransportError};

const DISABLE_NATIVE_CONTEXT_MENU: &str = "document.addEventListener('contextmenu',event=>event.preventDefault(),true);";
use crate::models::ApiRequestInput;
use crate::storage::Storage;
use crate::transport::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::webview::{Cookie, DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window,
};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

const HOST: &str = "135.10.141.31";
const ORIGIN: &str = "http://135.10.141.31:9000";
const ENTRY: &str = "http://135.10.141.31:9000/dacp/console/frame?menuActive=sql-query";
const EXTENSION_NAME: &str = "DACP SQL 工作台";
const EMBED_LABEL: &str = "dacp-embed";
const ONLINE_EMBED_LABEL: &str = "online-link-embed";

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum DownloadSource {
    Dacp,
    OnlineLink,
}

impl DownloadSource {
    fn allows(self, url: &url::Url) -> bool {
        match self {
            Self::Dacp => allowed_url(url) || url.as_str().starts_with(&format!("blob:{ORIGIN}/")),
            Self::OnlineLink => {
                matches!(url.scheme(), "data" | "http" | "https")
                    || matches!(url.origin(), url::Origin::Tuple(scheme, _, _) if url.scheme() == "blob" && matches!(scheme.as_str(), "http" | "https"))
            }
        }
    }

    fn feedback_key(self) -> &'static str {
        match self {
            Self::Dacp => "dacp-download",
            Self::OnlineLink => "online-link-download",
        }
    }

    fn default_filename(self) -> &'static str {
        match self {
            Self::Dacp => "查询结果.xlsx",
            Self::OnlineLink => "下载文件",
        }
    }
}

pub struct DacpManager {
    root: PathBuf,
    opening: tokio::sync::Mutex<()>,
    session: AtomicU64,
    extensions: std::sync::OnceLock<PathBuf>,
    downloads: Mutex<HashMap<(DownloadSource, url::Url), PathBuf>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DacpOpenInput {
    pub credential: Option<String>,
    pub bounds: Option<DacpBounds>,
}

#[derive(Deserialize)]
pub struct DacpCredentialInput {
    pub credential: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineLinkOpenInput {
    pub id: String,
    pub url: String,
    pub bounds: Option<DacpBounds>,
}

#[derive(Clone, Copy, Deserialize)]
pub struct DacpBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
#[derive(Serialize)]
pub struct DacpStatus {
    saved: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsInput {
    pub provider: String,
    pub protocol: Option<String>,
    pub base_url: String,
    pub api_key: String,
    pub model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonSettingsInput {
    pub default_path: String,
}

impl DacpManager {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            opening: tokio::sync::Mutex::new(()),
            session: AtomicU64::new(0),
            extensions: Default::default(),
            downloads: Mutex::new(HashMap::new()),
        }
    }

    fn global_scope(&self) -> PathBuf {
        self.root.join("global")
    }

    pub async fn scope(&self, state: &AppState) -> Result<PathBuf> {
        let view = state.state_view().await;
        if !view.session.authenticated {
            return Err(TransportError::validation("unauthenticated", "请先登录"));
        }
        let server = view.settings.server_url.trim_end_matches('/');
        let user = view
            .session
            .user
            .as_ref()
            .and_then(|user| user.get("id"))
            .ok_or_else(|| TransportError::validation("unauthenticated", "请重新登录"))?;
        let key = hex::encode(Sha256::digest(format!("{server}:{user}").as_bytes()));
        Ok(self.root.join(key))
    }

    pub async fn load_credential(&self, state: &AppState) -> Result<Zeroizing<String>> {
        let scope = self.scope(state).await?;
        let storage = Storage::new(scope)?;
        if let Some(value) = storage.load_dacp_credential()? {
            return Ok(value);
        }
        Storage::new(self.global_scope())?
            .load_dacp_credential()?
            .ok_or_else(|| {
                TransportError::validation("dacp_credential_required", "请在「头像 → 系统设置 → 环境变量」中填写 DACP_JSESSIONID")
            })
    }
}

pub(crate) fn require_main(window: &Webview) -> Result<()> {
    if window.label() != "main" {
        return Err(TransportError::new(
            ErrorKind::Auth,
            "window_not_allowed",
            "当前窗口不能执行此操作",
        ));
    }
    Ok(())
}

pub(crate) async fn authorize(state: &AppState) -> Result<()> {
    authorize_page(state, "dacp", "DACP查询菜单").await
}

async fn authorize_page(state: &AppState, page: &str, name: &str) -> Result<()> {
    let response = state
        .api_request(ApiRequestInput {
            method: "GET".into(),
            path: "/api/v1/menus".into(),
            query: Default::default(),
            headers: Default::default(),
            body: None,
            timeout_ms: Some(15_000),
            idempotency_key: None,
        })
        .await?;
    let allowed = response
        .data
        .pointer("/data/systemItems")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| item.get("page").and_then(serde_json::Value::as_str) == Some(page))
        });
    if !allowed {
        return Err(TransportError::new(
            ErrorKind::Auth,
            "page_not_allowed",
            format!("没有 {name} 菜单权限"),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn dacp_status(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
) -> Result<DacpStatus> {
    require_main(&window)?;
    credential_status(&state, &manager).await
}

pub(crate) async fn credential_status(state: &AppState, manager: &DacpManager) -> Result<DacpStatus> {
    let storage = Storage::new(manager.scope(&state).await?)?;
    Ok(DacpStatus {
        saved: storage.load_dacp_credential()?.is_some()
            || Storage::new(manager.global_scope())?
                .load_dacp_credential()?
                .is_some(),
    })
}

#[tauri::command]
pub async fn dacp_credential_save(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: DacpCredentialInput,
) -> Result<DacpStatus> {
    require_main(&window)?;
    authorize(&state).await?;
    validate_credential(&request.credential)?;
    let credential = Zeroizing::new(request.credential);
    let scope = manager.scope(&state).await?;
    Storage::new(scope)?.save_dacp_credential(&credential)?;
    Storage::new(manager.global_scope())?.save_dacp_credential(&credential)?;
    Ok(DacpStatus { saved: true })
}

// Serialized by manager.opening. Only the active workspace may show a child.
#[cfg(windows)]
fn child_view(app: &AppHandle, manager: &DacpManager, online: bool) -> Result<Webview> {
    let label = if online { ONLINE_EMBED_LABEL } else { EMBED_LABEL };
    if let Some(view) = app.get_webview(label) {
        return Ok(view);
    }
    let profile = main_webview_data_directory(app)?;
    let main = app.get_window("main").ok_or_else(|| native_error("主窗口不可用"))?;
    if manager.extensions.get().is_none() {
        let dir = manager.root.join("extensions");
        install_extension(&extension_source(app)?, &dir.join("sql-workbench"))?;
        let _ = manager.extensions.set(dir);
    }
    let extensions = manager.extensions.get().unwrap();
    let view = if online {
        build_online_child(&main, extensions, &profile)?
    } else {
        build_child(app, &main, &profile, extensions)?
    };
    if crate::webview_zoom::attach(&view, manager.root.join("zoom"), online).is_err() {
        let _ = view.close();
        return Err(native_error("无法初始化网页缩放"));
    }
    if view.hide().is_err() {
        let _ = view.close();
        return Err(native_error("无法隐藏嵌入页面"));
    }
    Ok(view)
}

#[tauri::command]
pub async fn embed_prewarm(
    window: Webview,
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    online: bool,
) -> Result<()> {
    require_main(&window)?;
    #[cfg(windows)]
    {
        let _opening = manager.opening.lock().await;
        manager.scope(&state).await?;
        child_view(&app, &manager, online)?;
    }
    Ok(())
}

#[tauri::command]
pub fn online_link_reset(window: Webview, app: AppHandle) -> Result<()> {
    require_main(&window)?;
    if let Some(view) = app.get_webview(ONLINE_EMBED_LABEL) {
        if view.hide().is_err() || view.navigate("about:blank".parse().unwrap()).is_err() {
            let _ = view.close();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn dacp_open(
    window: Webview,
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: DacpOpenInput,
) -> Result<DacpStatus> {
    require_main(&window)?;
    let supplied = request.credential.map(Zeroizing::new);
    let _opening = manager.opening.lock().await;
    let scope = manager.scope(&state).await?;
    authorize(&state).await?;
    let storage = Storage::new(scope.clone())?;
    let credential = match supplied {
        Some(value) => Some(value),
        None => storage
            .load_dacp_credential()?
            .or(Storage::new(manager.global_scope())?.load_dacp_credential()?),
    }
    .ok_or_else(|| {
        TransportError::validation(
            "dacp_credential_required",
            "请在「头像 → 系统设置 → 环境变量」中填写 DACP_JSESSIONID",
        )
    })?;
    validate_credential(&credential)?;
    #[cfg(not(windows))]
    return Err(TransportError::validation(
        "dacp_platform_unsupported",
        "DACP查询目前仅支持 Windows 客户端",
    ));
    #[cfg(windows)]
    {
        close_popup_windows(&app);
        let dacp = child_view(&app, &manager, false)?;
        let entry: url::Url = ENTRY.parse().unwrap();
        // The profile is shared. Only remove conflicting cookies sent to this
        // entry, and replace /dacp in place without a session-less interval.
        for cookie in dacp
            .cookies_for_url(entry.clone())
            .map_err(|_| native_error("无法读取 DACP 会话"))?
        {
            if cookie.name() == "JSESSIONID"
                && cookie.path() != Some("/dacp")
                && cookie
                    .domain()
                    .is_some_and(|domain| domain.trim_start_matches('.') == HOST)
            {
                dacp.delete_cookie(cookie)
                    .map_err(|_| native_error("无法更新 DACP 会话"))?;
            }
        }
        dacp.set_cookie(
            Cookie::build(("JSESSIONID", credential.as_str()))
                .domain(HOST)
                .path("/dacp")
                .http_only(true)
                .secure(false)
                .build(),
        )
        .map_err(|_| native_error("无法设置 DACP 会话"))?;
        // No artificial expiry: a saved value cannot extend the server session.
        storage.save_dacp_credential(&credential)?;
        Storage::new(manager.global_scope())?.save_dacp_credential(&credential)?;
        if manager.scope(&state).await? != scope {
            let _ = dacp.close();
            return Err(native_error("登录用户已变化，请重新打开"));
        }
        if let Some(bounds) = request.bounds {
            apply_bounds(&dacp, bounds)?;
        }
        dacp.navigate(entry)
            .map_err(|_| native_error("无法打开 DACP"))?;
        Ok(DacpStatus { saved: true })
    }
}

#[tauri::command]
pub fn dacp_resize(app: AppHandle, bounds: DacpBounds) -> Result<()> {
    let dacp = app
        .get_webview(EMBED_LABEL)
        .ok_or_else(|| native_error("DACP 页面尚未打开"))?;
    apply_bounds(&dacp, bounds)
}

#[tauri::command]
pub fn dacp_set_visible(window: Webview, app: AppHandle, visible: bool) -> Result<()> {
    require_main(&window)?;
    let dacp = app
        .get_webview(EMBED_LABEL)
        .ok_or_else(|| native_error("DACP 页面尚未打开"))?;
    if visible {
        dacp.show()
            .map_err(|_| native_error("无法显示 DACP 页面"))?;
        let _ = dacp.eval("window.dispatchEvent(new Event('rightdata:dacp-resume'))");
        dacp.set_focus()
            .map_err(|_| native_error("无法聚焦 DACP 页面"))?;
    } else {
        dacp.hide().map_err(|_| native_error("无法隐藏 DACP 页面"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn dacp_close(app: AppHandle) -> Result<()> {
    close_dacp(&app);
    Ok(())
}

#[tauri::command]
pub async fn online_link_open(
    window: Webview,
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    request: OnlineLinkOpenInput,
) -> Result<()> {
    require_main(&window)?;
    let scope = manager.scope(&state).await?;
    authorize_page(&state, "online-links", "在线链接").await?;
    let url = url::Url::parse(request.url.trim())
        .map_err(|_| TransportError::validation("invalid_online_link", "在线链接地址无效"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(TransportError::validation(
            "invalid_online_link",
            "只允许打开 HTTP 或 HTTPS 链接",
        ));
    }
    if request.id.is_empty()
        || !request
            .id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(TransportError::validation(
            "invalid_online_link",
            "在线链接标识无效",
        ));
    }
    let authorized = state
        .api_request(ApiRequestInput {
            method: "POST".into(),
            path: format!("/api/v1/online-links/{}/open", request.id.trim()),
            query: Default::default(),
            headers: Default::default(),
            body: None,
            timeout_ms: Some(15_000),
            idempotency_key: None,
        })
        .await?;
    let target = authorized
        .data
        .pointer("/data/url")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| native_error("在线链接地址不可用"))?;
    let url = url::Url::parse(target)
        .map_err(|_| TransportError::validation("invalid_online_link", "在线链接地址无效"))?;
    let _opening = manager.opening.lock().await;
    #[cfg(not(windows))]
    {
        let _ = app;
        return Err(TransportError::validation(
            "online_link_platform_unsupported",
            "在线链接嵌入目前仅支持 Windows 客户端",
        ));
    }
    #[cfg(windows)]
    {
        if manager.scope(&state).await? != scope || !allowed_online_url(&url) || !url.has_host() {
            return Err(native_error("登录用户或链接已变化，请重新打开"));
        }
        let view = child_view(&app, &manager, true)?;
        let result = (|| {
            apply_bounds(
                &view,
                request.bounds.unwrap_or(DacpBounds {
                    x: 0.0,
                    y: 0.0,
                    width: 980.0,
                    height: 640.0,
                }),
            )?;
            view.navigate(url)
                .map_err(|_| native_error("无法打开在线链接"))?;
            Ok(())
        })();
        if result.is_err() {
            let _ = view.close();
        }
        result
    }
}

#[tauri::command]
pub fn online_link_resize(window: Webview, app: AppHandle, bounds: DacpBounds) -> Result<()> {
    require_main(&window)?;
    let view = app
        .get_webview(ONLINE_EMBED_LABEL)
        .ok_or_else(|| native_error("在线链接尚未打开"))?;
    apply_bounds(&view, bounds)
}

#[tauri::command]
pub fn online_link_set_visible(window: Webview, app: AppHandle, visible: bool) -> Result<()> {
    require_main(&window)?;
    let view = app
        .get_webview(ONLINE_EMBED_LABEL)
        .ok_or_else(|| native_error("在线链接尚未打开"))?;
    if visible {
        view.show().map_err(|_| native_error("无法显示在线链接"))?;
        view.set_focus()
            .map_err(|_| native_error("无法聚焦在线链接"))?;
    } else {
        view.hide().map_err(|_| native_error("无法隐藏在线链接"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn online_link_close(window: Webview, app: AppHandle) -> Result<()> {
    require_main(&window)?;
    if let Some(view) = app.get_webview(ONLINE_EMBED_LABEL) {
        let _ = view.close();
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_settings_get(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
) -> Result<serde_json::Value> {
    require_main(&window)?;
    let scope = manager.scope(&state).await?;
    let storage = Storage::new(scope)?;
    let raw = storage.load_app_secret("ai-settings.enc", b"rightdata/ai-settings/v1")?;
    let Some(raw) = raw else {
        return Ok(serde_json::json!({"items": []}));
    };
    let mut value: serde_json::Value =
        serde_json::from_str(raw.as_str()).map_err(|_| native_error("AI 配置已损坏"))?;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "apiKeyConfigured".into(),
            serde_json::Value::Bool(
                object
                    .get("apiKey")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|key| !key.is_empty()),
            ),
        );
        object.remove("apiKey");
    }
    Ok(serde_json::json!({"items": [value]}))
}

#[tauri::command]
pub async fn ai_settings_save(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    input: AiSettingsInput,
) -> Result<serde_json::Value> {
    require_main(&window)?;
    if input.provider.trim().is_empty()
        || input.provider.len() > 32
        || input.base_url.len() > 500
        || input.api_key.len() > 2048
        || input.protocol.as_deref().is_some_and(|value| !matches!(value, "chat-completions" | "responses"))
    {
        return Err(TransportError::validation(
            "invalid_ai_settings",
            "AI 配置字段无效",
        ));
    }
    let scope = manager.scope(&state).await?;
    let storage = Storage::new(scope)?;
    let existing = storage
        .load_app_secret("ai-settings.enc", b"rightdata/ai-settings/v1")?
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw.as_str()).ok());
    let api_key = if input.api_key.is_empty() {
        existing
            .as_ref()
            .and_then(|value| value.get("apiKey"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        input.api_key
    };
    let protocol = input.protocol.as_deref()
        .or_else(|| existing.as_ref().and_then(|value| value["protocol"].as_str()))
        .unwrap_or("chat-completions");
    storage.save_app_secret("ai-settings.enc", b"rightdata/ai-settings/v1", &serde_json::json!({"provider": input.provider.trim(), "baseUrl": input.base_url.trim(), "apiKey": api_key, "model": input.model.unwrap_or_default(), "protocol": protocol}).to_string())?;
    Ok(serde_json::json!({"saved": true, "provider": input.provider.trim()}))
}

#[tauri::command]
pub async fn python_settings_get(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
) -> Result<serde_json::Value> {
    require_main(&window)?;
    let scope = manager.scope(&state).await?;
    let storage = Storage::new(scope)?;
    let raw = storage.load_app_secret("python-settings.enc", b"rightdata/python-settings/v1")?;
    let default_path = raw
        .and_then(|value| serde_json::from_str::<serde_json::Value>(value.as_str()).ok())
        .and_then(|value| {
            value
                .get("defaultPath")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default();
    Ok(serde_json::json!({"defaultPath": default_path}))
}

#[tauri::command]
pub async fn python_settings_save(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    input: PythonSettingsInput,
) -> Result<serde_json::Value> {
    require_main(&window)?;
    let default_path = input.default_path.trim();
    if default_path.len() > 500 {
        return Err(TransportError::validation(
            "invalid_python_settings",
            "Python 环境路径过长",
        ));
    }
    let scope = manager.scope(&state).await?;
    let storage = Storage::new(scope)?;
    storage.save_app_secret(
        "python-settings.enc",
        b"rightdata/python-settings/v1",
        &serde_json::json!({"defaultPath": default_path}).to_string(),
    )?;
    Ok(serde_json::json!({"saved": true, "defaultPath": default_path}))
}

fn validate_credential(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 512
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(TransportError::validation(
            "dacp_credential_invalid",
            "请输入有效的 JSESSIONID 值",
        ));
    }
    Ok(())
}

fn native_error(message: &str) -> TransportError {
    TransportError::new(ErrorKind::Storage, "dacp_failed", message)
}
fn allowed_url(url: &url::Url) -> bool {
    url.as_str() == "about:blank"
        || (url.origin().ascii_serialization() == ORIGIN
            && (url.path() == "/dacp" || url.path().starts_with("/dacp/")))
}

fn allowed_online_url(url: &url::Url) -> bool {
    url.as_str() == "about:blank"
        || (matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
}

fn login_url(url: &url::Url) -> bool {
    url.origin().ascii_serialization() == ORIGIN && url.path().starts_with("/dacp/login")
}

// Every popup shares the embedded view's generation. The first login redirect
// retires the whole group before any more windows can be created.
fn retire_session(current: &AtomicU64, session: u64) -> bool {
    current.compare_exchange(session, session + 1, Ordering::AcqRel, Ordering::Acquire).is_ok()
}

fn allow_session_navigation(app: &AppHandle, session: u64, url: &url::Url) -> bool {
    let manager = app.state::<DacpManager>();
    if !login_url(url) {
        return manager.session.load(Ordering::Acquire) == session && allowed_url(url);
    }
    if retire_session(&manager.session, session) {
        let app = app.clone();
        // Closing a WebView synchronously inside its navigation callback can
        // block the Windows event loop, including the tray's Exit command.
        tauri::async_runtime::spawn(async move {
            let manager = app.state::<DacpManager>();
            let _opening = manager.opening.lock().await;
            if manager.session.load(Ordering::Acquire) == session + 1 {
                close_dacp(&app);
                feedback(&app, "dacp-login", "error", "DACP 登录已失效，请在系统设置中更新 DACP_JSESSIONID");
            }
        });
    }
    false
}

fn close_dacp(app: &AppHandle) {
    app.state::<DacpManager>().session.fetch_add(1, Ordering::AcqRel);
    if let Some(view) = app.get_webview(EMBED_LABEL) {
        let _ = view.close();
    }
    close_popup_windows(app);
}

pub(crate) fn close_windows(app: &AppHandle) {
    close_dacp(app);
    if let Some(view) = app.get_webview(ONLINE_EMBED_LABEL) {
        let _ = view.close();
    }
}

fn close_popup_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with("dacp-") && label != EMBED_LABEL {
            let _ = window.close();
        }
    }
}

fn apply_bounds(webview: &Webview, bounds: DacpBounds) -> Result<()> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.width < 1.0
        || bounds.height < 1.0
        || bounds.width > 10000.0
        || bounds.height > 10000.0
    {
        return Err(TransportError::validation(
            "dacp_bounds_invalid",
            "DACP 页面尺寸无效",
        ));
    }
    webview
        .set_position(LogicalPosition::new(bounds.x, bounds.y))
        .map_err(|_| native_error("无法调整 DACP 页面位置"))?;
    webview
        .set_size(LogicalSize::new(bounds.width, bounds.height))
        .map_err(|_| native_error("无法调整 DACP 页面尺寸"))?;
    Ok(())
}

#[cfg(windows)]
fn main_webview_data_directory(app: &AppHandle) -> Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("RIGHTDATA_CLIENT_DATA_DIR") {
        let root = PathBuf::from(value);
        if !root.is_absolute() {
            return Err(TransportError::validation(
                "invalid_data_dir",
                "RIGHTDATA_CLIENT_DATA_DIR 必须是绝对路径",
            ));
        }
        return Ok(root.join("main-webview"));
    }
    app.path()
        .app_local_data_dir()
        .map_err(|_| native_error("无法确定 WebView2 数据目录"))
}

fn feedback(app: &AppHandle, key: &str, kind: &str, message: &str) {
    let _ = app.emit_to(
        "main",
        "dacp-feedback",
        serde_json::json!({"key":key,"type":kind,"message":message}),
    );
}

fn build_window(
    app: &AppHandle,
    label: &str,
    profile: &Path,
    extensions: &Path,
    session: u64,
    features: Option<tauri::webview::NewWindowFeatures>,
) -> Result<WebviewWindow> {
    let handle = app.clone();
    let navigation = app.clone();
    let popup_profile = profile.to_owned();
    let popup_extensions = extensions.to_owned();
    let mut builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .initialization_script_for_all_frames(DISABLE_NATIVE_CONTEXT_MENU)
    .initialization_script_for_all_frames(include_str!("dacp-expiry.js"))
    .title("DACP查询")
    .inner_size(1360.0, 860.0)
    .min_inner_size(980.0, 640.0)
    .center()
    .data_directory(profile.to_owned())
    .browser_extensions_enabled(true)
    .extensions_path(extensions)
    .disable_drag_drop_handler()
    .on_navigation(move |url| allow_session_navigation(&navigation, session, url))
    .on_new_window(move |url, features| {
        if !allow_session_navigation(&handle, session, &url) {
            return NewWindowResponse::Deny;
        }
        let label = format!("dacp-popup-{}", uuid::Uuid::new_v4());
        match build_window(
            &handle,
            &label,
            &popup_profile,
            &popup_extensions,
            session,
            Some(features),
        ) {
            Ok(window) => NewWindowResponse::Create { window },
            Err(_) => NewWindowResponse::Deny,
        }
    })
    .on_page_load(move |view, payload| {
        if matches!(payload.event(), PageLoadEvent::Started) && login_url(payload.url()) {
            allow_session_navigation(view.app_handle(), session, payload.url());
        }
    })
    .on_download(|webview, event| handle_download(webview.app_handle(), DownloadSource::Dacp, event));
    if let Some(features) = features {
        builder = builder.window_features(features);
    }
    #[cfg(debug_assertions)]
    if let Some(port) = std::env::var("RIGHTDATA_DACP_DEBUG_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port != 0)
    {
        builder = builder.additional_browser_args(&format!(
            "--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"
        ));
    }
    builder
        .build()
        .map_err(|_| native_error("无法打开 DACP 窗口，请检查 WebView2 运行时"))
}

#[cfg(windows)]
fn build_child(
    app: &AppHandle,
    window: &Window,
    profile: &Path,
    extensions: &Path,
) -> Result<Webview> {
    let session = app.state::<DacpManager>().session.fetch_add(1, Ordering::AcqRel) + 1;
    let handle = app.clone();
    let navigation = app.clone();
    let popup_profile = profile.to_owned();
    let popup_extensions = extensions.to_owned();
    let builder = WebviewBuilder::new(
        EMBED_LABEL,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .data_directory(profile.to_owned())
    .browser_extensions_enabled(true)
    .extensions_path(extensions)
    .disable_drag_drop_handler()
    .focused(false)
    .zoom_hotkeys_enabled(true)
    .auto_resize()
    .on_navigation(move |url| allow_session_navigation(&navigation, session, url))
    .initialization_script_for_all_frames(DISABLE_NATIVE_CONTEXT_MENU)
    .initialization_script_for_all_frames(include_str!("dacp-expiry.js"))
    .initialization_script_for_all_frames(include_str!("dacp-recovery.js"))
    .on_new_window(move |url, features| {
        if !allow_session_navigation(&handle, session, &url) {
            return NewWindowResponse::Deny;
        }
        let label = format!("dacp-popup-{}", uuid::Uuid::new_v4());
        match build_window(
            &handle,
            &label,
            &popup_profile,
            &popup_extensions,
            session,
            Some(features),
        ) {
            Ok(window) => NewWindowResponse::Create { window },
            Err(_) => NewWindowResponse::Deny,
        }
    })
    .on_page_load(move |view, payload| {
        if matches!(payload.event(), PageLoadEvent::Started) && login_url(payload.url()) {
            allow_session_navigation(view.app_handle(), session, payload.url());
        }
    })
    .on_download(|webview, event| handle_download(webview.app_handle(), DownloadSource::Dacp, event));
    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|_| native_error("无法嵌入 DACP 页面，请检查 WebView2 运行时"))
}

#[cfg(windows)]
fn build_online_child(
    window: &Window,
    extensions: &Path,
    profile: &Path,
) -> Result<Webview> {
    let app = window.app_handle().clone();
    let navigation_app = app.clone();
    let builder = WebviewBuilder::new(
        ONLINE_EMBED_LABEL,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .data_directory(profile.to_owned())
    .browser_extensions_enabled(true)
    .extensions_path(extensions)
    .disable_drag_drop_handler()
    .focused(false)
    .zoom_hotkeys_enabled(true)
    .auto_resize()
    .initialization_script_for_all_frames(DISABLE_NATIVE_CONTEXT_MENU)
    .initialization_script_for_all_frames(include_str!("online-link-navigation.js"))
    .on_navigation(move |url| {
        // A fixed, cancelled navigation gives the remote page no IPC access.
        if url.as_str() == "https://rightdata.invalid/online-link-back" {
            let _ = navigation_app.emit_to("main", "online-link-back", ());
            return false;
        }
        allowed_online_url(url)
    })
    .on_new_window(move |url, _| {
        if matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && let Some(view) = app.get_webview(ONLINE_EMBED_LABEL)
        {
            tauri::async_runtime::spawn(async move {
                let _ = view.navigate(url);
            });
        }
        NewWindowResponse::Deny
    })
    .on_download(|webview, event| handle_download(webview.app_handle(), DownloadSource::OnlineLink, event));
    let builder = if let Some(args) = crate::debug_browser_args() {
        builder.additional_browser_args(&args)
    } else {
        builder
    };
    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|error| native_error(&format!("无法打开在线链接：{error}")))
}

fn extension_source(app: &AppHandle) -> Result<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../extensions/dacp-workbench/.output/edge-mv3");
        if source.join("manifest.json").is_file() {
            return Ok(source);
        }
    }
    let source = app
        .path()
        .resource_dir()
        .map_err(|_| native_error("无法定位 DACP 工作台资源"))?
        .join("dacp-extension");
    if !source.join("manifest.json").is_file() {
        return Err(native_error("DACP 工作台资源缺失，请重新安装客户端"));
    }
    Ok(source)
}

fn install_extension(source: &Path, target: &Path) -> Result<()> {
    fn copy_files(source: &Path, target: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(target)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            if entry.file_type()?.is_symlink() {
                return Err(std::io::Error::other("unsupported resource"));
            }
            let destination = target.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                copy_files(&entry.path(), &destination)?;
            } else {
                std::fs::copy(entry.path(), destination)?;
            }
        }
        Ok(())
    }
    let manifest: serde_json::Value = serde_json::from_slice(
        &std::fs::read(source.join("manifest.json"))
            .map_err(|_| native_error("无法读取 DACP 工作台资源"))?,
    )
    .map_err(|_| native_error("DACP 工作台资源无效"))?;
    if manifest.get("name").and_then(serde_json::Value::as_str) != Some(EXTENSION_NAME) {
        return Err(native_error("DACP 工作台资源无效"));
    }
    // A stable path retains the extension ID and storage across app upgrades.
    copy_files(source, target).map_err(|_| native_error("无法安装本机 DACP 工作台"))
}

fn handle_download(app: &AppHandle, source: DownloadSource, event: DownloadEvent<'_>) -> bool {
    let manager = app.state::<DacpManager>();
    let feedback_key = source.feedback_key();
    match event {
        DownloadEvent::Requested { url, destination } => {
            if !source.allows(&url) {
                return false;
            }
            let Ok(mut downloads) = manager.downloads.lock() else {
                return false;
            };
            let key = (source, url);
            if downloads.contains_key(&key) {
                return false;
            }
            let directory = manager
                .root
                .join("downloads")
                .join(uuid::Uuid::new_v4().to_string());
            if std::fs::create_dir_all(&directory).is_err() {
                feedback(app, feedback_key, "error", "无法准备下载文件");
                return false;
            }
            let name = destination
                .file_name()
                .unwrap_or(std::ffi::OsStr::new(source.default_filename()));
            *destination = directory.join(name);
            downloads.insert(key, destination.clone());
        }
        DownloadEvent::Finished { url, success, .. } => {
            let path = manager
                .downloads
                .lock()
                .ok()
                .and_then(|mut downloads| downloads.remove(&(source, url)));
            if let Some(path) = path {
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if success {
                        let name = path.file_name().unwrap_or_default().to_string_lossy();
                        let mut dialog = app.dialog().file().set_file_name(name.as_ref());
                        #[cfg(desktop)]
                        if let Some(main) = app.get_window("main") {
                            dialog = dialog.set_parent(&main);
                        }
                        let chosen = dialog.blocking_save_file();
                        match chosen {
                            None => feedback(&app, feedback_key, "info", "已取消保存"),
                            Some(chosen) => match chosen
                                .into_path()
                                .ok()
                                .and_then(|target| std::fs::copy(&path, target).ok())
                            {
                                Some(_) => feedback(&app, feedback_key, "success", "文件已保存"),
                                None => feedback(&app, feedback_key, "error", "文件保存失败"),
                            },
                        }
                    } else {
                        feedback(&app, feedback_key, "error", "文件下载失败");
                    }
                    let _ = std::fs::remove_file(&path);
                    if let Some(parent) = path.parent() {
                        let _ = std::fs::remove_dir(parent);
                    }
                });
            }
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_input_rejects_cookie_headers_and_control_characters() {
        assert!(validate_credential("test-session_1.route-2").is_ok());
        for value in ["", "JSESSIONID=value", "a;b", "a\r\nb", "a b", "中文"] {
            assert!(validate_credential(value).is_err());
        }
        assert!(validate_credential(&"x".repeat(513)).is_err());
    }
    #[test]
    fn expiry_is_handled_once_and_stale_popups_cannot_retire_a_new_view() {
        let current = AtomicU64::new(1);
        assert!(login_url(&format!("{ORIGIN}/dacp/login?redirect=1").parse().unwrap()));
        assert!(!login_url(&ENTRY.parse().unwrap()));
        assert!(!login_url(&"https://example.org/dacp/login".parse().unwrap()));
        assert!(retire_session(&current, 1));
        assert!(!retire_session(&current, 1));
        current.store(3, Ordering::Release);
        assert!(!retire_session(&current, 1));
        assert!(retire_session(&current, 3));
    }

    #[test]
    fn remote_navigation_stays_in_dacp_and_cannot_reach_local_app() {
        assert!(allowed_url(&ENTRY.parse().unwrap()));
        assert!(allowed_url(
            &format!("{ORIGIN}/dacp/login").parse().unwrap()
        ));
        for url in [
            "http://localhost:1421",
            "http://tauri.localhost",
            "file:///C:/Users",
            "http://135.10.141.31:9001/dacp/",
            "http://135.10.141.31:9000/dacp-other",
            "https://example.com",
        ] {
            assert!(!allowed_url(&url.parse().unwrap()));
        }
    }
}
