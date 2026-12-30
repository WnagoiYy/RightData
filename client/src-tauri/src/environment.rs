use std::collections::BTreeMap;

use serde::Deserialize;
use tauri::Webview;
use tokio::sync::Mutex;

use crate::dacp::{DacpManager, authorize, require_main};
use crate::error::{Result, TransportError};
use crate::storage::Storage;
use crate::transport::AppState;

const DACP_SESSION: &str = "DACP_JSESSIONID";
const FILE: &str = "environment.enc";
const AAD: &[u8] = b"rightdata/environment/v1";
static ENVIRONMENT_LOCK: Mutex<()> = Mutex::const_new(());

type Environment = BTreeMap<String, String>;

#[derive(Deserialize)]
pub struct EnvironmentChange {
    name: String,
    value: Option<String>,
}

fn read(storage: &Storage) -> Result<Environment> {
    match storage.load_app_secret(FILE, AAD)? {
        Some(raw) => serde_json::from_str(&raw)
            .map_err(|_| TransportError::storage("应用环境变量配置已损坏")),
        None => Ok(Environment::new()),
    }
}

fn update(storage: &Storage, input: EnvironmentChange) -> Result<Vec<String>> {
    let name = input.name.trim();
    let mut chars = name.bytes();
    if !chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == b'_')
        || !chars.all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
    {
        return Err(TransportError::validation(
            "invalid_environment_name",
            "变量名须以字母或下划线开头，只能包含字母、数字和下划线",
        ));
    }
    if name.eq_ignore_ascii_case(DACP_SESSION) {
        return Err(TransportError::validation(
            "reserved_environment_name",
            "请在 DACP_JSESSIONID 输入框中修改该变量",
        ));
    }
    if input
        .value
        .as_deref()
        .is_some_and(|value| value.contains('\0'))
    {
        return Err(TransportError::validation(
            "invalid_environment_value",
            "变量值不能包含空字符",
        ));
    }
    let mut variables = read(storage)?;
    if let Some(previous) = variables
        .keys()
        .find(|key| key.eq_ignore_ascii_case(name))
        .cloned()
    {
        variables.remove(&previous);
    }
    if let Some(value) = input.value {
        variables.insert(name.to_owned(), value);
    }
    let raw = serde_json::to_string(&variables)
        .map_err(|_| TransportError::storage("无法保存应用环境变量"))?;
    storage.save_app_secret(FILE, AAD, &raw)?;
    Ok(variables.into_keys().collect())
}

#[tauri::command]
pub async fn app_environment_list(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
) -> Result<Vec<String>> {
    require_main(&window)?;
    let scope = manager.scope(&state).await?;
    let _guard = ENVIRONMENT_LOCK.lock().await;
    Ok(read(&Storage::new(scope)?)?.into_keys().collect())
}

#[tauri::command]
pub async fn app_environment_update(
    window: Webview,
    state: tauri::State<'_, AppState>,
    manager: tauri::State<'_, DacpManager>,
    input: EnvironmentChange,
) -> Result<Vec<String>> {
    require_main(&window)?;
    let scope = manager.scope(&state).await?;
    let _guard = ENVIRONMENT_LOCK.lock().await;
    update(&Storage::new(scope)?, input)
}

pub(crate) async fn for_script(state: &AppState, manager: &DacpManager) -> Result<Environment> {
    let scope = manager.scope(state).await?;
    let variables = {
        let _guard = ENVIRONMENT_LOCK.lock().await;
        read(&Storage::new(scope.clone())?)?
    };
    if manager.scope(state).await? != scope {
        return Err(TransportError::validation("environment_scope_changed", "登录状态已变更，请重新运行任务"));
    }
    Ok(variables)
}

pub async fn for_workflow(state: &AppState, manager: &DacpManager) -> Result<Environment> {
    let scope = manager.scope(state).await?;
    let mut variables = {
        let _guard = ENVIRONMENT_LOCK.lock().await;
        read(&Storage::new(scope.clone())?)?
    };
    if let Ok(session_id) = manager.load_credential(state).await
        && authorize(state).await.is_ok()
    {
        variables.insert(DACP_SESSION.to_owned(), session_id.as_str().to_owned());
    }
    if manager.scope(state).await? != scope {
        return Err(TransportError::validation(
            "environment_scope_changed",
            "登录状态已变更，请重新运行流程",
        ));
    }
    Ok(variables)
}
