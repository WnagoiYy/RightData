mod agent;
#[path = "../../platform/build_defaults.rs"]
mod build_defaults;
mod client_events;
mod collector;
pub(crate) mod workflow;
mod dacp_rows;
mod workflow_sql;
mod commands;
#[path = "../../platform/connection_address.rs"]
mod connection_address;
mod dacp;
#[cfg(windows)]
mod webview_zoom;
mod environment;
mod error;
#[path = "../../platform/launch_agent.rs"]
mod launch_agent;
mod models;
mod mcp;
mod network_service;
mod screen;
mod storage;
mod transport;
mod updater;
#[cfg(target_os = "macos")]
mod macos_update;

use collector::*;
use commands::*;
use mcp::transfer::mcp_save_export;
use mcp::{mcp_exports, mcp_status};
use dacp::{
    ai_settings_get, ai_settings_save, dacp_close, dacp_credential_save, dacp_open, dacp_resize,
    dacp_set_visible, dacp_status, embed_prewarm, online_link_reset, online_link_close, online_link_open, online_link_resize,
    online_link_set_visible, python_settings_get, python_settings_save,
};
use environment::{app_environment_list, app_environment_update};
use error::TransportError;
use screen::ScreenManager;
use std::path::PathBuf;
use tauri::{
    Manager,
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
};
use transport::AppState;

const TRAY_SHOW_ID: &str = "show-main";
const TRAY_EXIT_ID: &str = "exit-app";

pub(crate) fn debug_browser_args() -> Option<String> {
    #[cfg(debug_assertions)]
    {
        let port = std::env::var("RIGHTDATA_TEST_DEBUG_PORT")
            .ok()?
            .parse::<u16>()
            .ok()
            .filter(|port| *port != 0)?;
        Some(format!(
            "--remote-debugging-port={port} --remote-debugging-address=127.0.0.1"
        ))
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn install_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, TRAY_SHOW_ID, "打开主窗口", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, TRAY_EXIT_ID, "完全退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &exit])?;
    let mut tray = TrayIconBuilder::with_id("rightdata-main")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("贵州权益数据平台")
        .on_menu_event(|app, event| match event.id().as_ref() {
            TRAY_SHOW_ID => show_main_window(app),
            TRAY_EXIT_ID => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }
    tray.build(app)?;
    Ok(())
}

// A regular tauri dev session must not adopt or modify the installed client's connection.
#[cfg(debug_assertions)]
fn local_development() -> bool {
    ["RIGHTDATA_CLIENT_DATA_DIR", "RIGHTDATA_NETWORK_PIPE", "RIGHTDATA_NETWORK_SOCKET"]
        .iter()
        .all(|key| std::env::var_os(key).is_none())
}

fn app_data_root(app: &tauri::App) -> error::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(value) = std::env::var_os("RIGHTDATA_CLIENT_DATA_DIR") {
        let root = PathBuf::from(value);
        if !root.is_absolute() {
            return Err(TransportError::validation(
                "invalid_data_dir",
                "RIGHTDATA_CLIENT_DATA_DIR 必须是绝对路径",
            ));
        }
        return Ok(root);
    }
    let root = app.path().app_data_dir()
        .map_err(|_| TransportError::storage("无法确定客户端本地数据目录"))?;
    #[cfg(debug_assertions)]
    if local_development() {
        return Ok(root.join("development"));
    }
    Ok(root)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
 if std::env::args_os().nth(1).is_some_and(|s|s=="--rd-sql-worker"){workflow::development::engine::worker();return;}
    let mut context = tauri::generate_context!();
    #[cfg(all(desktop, not(debug_assertions)))]
    if let Some(window) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        window.maximized = true;
    }
    #[cfg(debug_assertions)]
    if let Some(root) = std::env::var_os("RIGHTDATA_CLIENT_DATA_DIR")
        && let Some(window) = context.config_mut().app.windows.first_mut()
    {
        let root = PathBuf::from(root);
        if root.is_absolute() {
            window.data_directory = Some(root.join("main-webview"));
        }
    }
    if let Some(args) = debug_browser_args()
        && let Some(window) = context.config_mut().app.windows.first_mut()
    {
        window.additional_browser_args = Some(args);
    }
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("rd-screen", |context, request, responder| {
            let manager = context
                .app_handle()
                .state::<ScreenManager>()
                .inner()
                .clone();
            let window_label = context.webview_label().to_string();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                responder.respond(manager.protocol_response(&window_label, request));
            });
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let root = app_data_root(app)?;
            #[cfg(windows)]
            if let Some(main) = app.get_webview("main") {
                main.set_zoom(1.0)?;
            }
            let updater = updater::UpdateManager::from_build(root.join("updates"));
            #[cfg(target_os = "macos")]
            let relaunch = macos_update::relaunch_id();
            #[cfg(target_os = "macos")]
            if let Some(id) = &relaunch {
                updater.record("restart_started", format_args!("version={} id={id}", env!("CARGO_PKG_VERSION")));
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = network_service::initialize_macos(&app.path().resource_dir()?) {
                if relaunch.is_some() {
                    updater.record("restart_failed", format_args!("stage=network_service code={}", error.code));
                }
                return Err(error.into());
            }
            let state = AppState::new(root.clone())?;
            app.manage(state);
            app.manage(mcp::Mcp::new(root.clone()));
            let handle=app.handle().clone();
            tauri::async_runtime::spawn(async move { if let Err(e)=mcp::Mcp::listen(handle).await { eprintln!("MCP: {}",e.message); } });
            let event_queue = client_events::ClientEventQueue::open(root.clone())?;
            let event_queue_error = event_queue.initialization_error();
            app.manage(event_queue);
            app.manage(updater);
            app.manage(ScreenManager::new(root.join("screens")));
            app.manage(dacp::DacpManager::new(root.join("dacp")));
            app.manage(agent::AgentRuns::default());
            app.manage(PreviewStore::default());
            app.manage(QueryCancellations::default());
            install_tray(app)?;
            #[cfg(target_os = "macos")]
            if let Some(id) = &relaunch {
                macos_update::mark_restarted(&root.join("updates"), id);
            }
            let initialization_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = initialization_handle.state::<AppState>();
                if let Err(error) = state.initialize_network_service().await {
                    state.mark_disconnected(&error).await;
                }
            });
            if event_queue_error.is_none() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    deliver_client_events(&handle).await;
                });
            }
            let scheduler_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(15));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let handle=scheduler_handle.clone();
                    tauri::async_runtime::spawn(async move {workflow::development::tick(&handle.state::<AppState>(),&handle.state::<dacp::DacpManager>()).await;});
                    collector::run_scheduled_jobs(&scheduler_handle).await;
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && let tauri::WindowEvent::CloseRequested { api, .. } = event
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            transport_get_state,
            mcp_status,
            mcp_exports,
            mcp_save_export,
            transport_get_logs,
            transport_configure,
            transport_probe,
            network_service_get_state,
            network_service_set_enabled,
            network_service_set_autostart,
            export_event_enqueue,
            export_event_status,
            client_update_check,
            client_update_download,
            client_update_install,
            auth_login,
            auth_restore,
            auth_logout,
            api_request,
            cancel_query,
            pick_database_package,
            api_upload,
            api_download,
            api_download_read,
            desktop_save_file,
            app_exit,
            preview_open,
            preview_get_state,
            screen_prepare,
            screen_release,
            dacp_status,
            dacp_credential_save,
            app_environment_list,
            app_environment_update,
            embed_prewarm,
            online_link_reset,
            dacp_open,
            dacp_resize,
            dacp_set_visible,
            dacp_close,
            online_link_open,
            online_link_resize,
            online_link_set_visible,
            online_link_close,
            agent::agent_threads,
            agent::agent_messages,
            agent::agent_extensions,
            agent::agent_open_extensions,
            agent::agent_send,
            agent::agent_cancel,
            agent::agent_tool_result,
            ai_settings_get,
            ai_settings_save,
            python_settings_get,
            python_settings_save,
            collector_job_list,
            collector_job_save,
            collector_job_delete,
            collector_job_transfer,
            collector_preview,
            workflow_file_dialog,
            workflow::development::development_command,
            collector_runtime_list,
            collector_runtime_verify,
            collector_run_start,
            collector_run_pause,
            collector_run_list,
        ])
        .run(context)
        .expect("error while running RightData desktop application");
}

#[cfg(test)]
mod security_tests {
    #[test]
    fn production_csp_blocks_web_network_and_capability_has_no_remote_origin() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = config
            .pointer("/app/security/csp")
            .and_then(serde_json::Value::as_str)
            .unwrap();
        assert!(csp.contains("connect-src ipc: http://ipc.localhost"));
        assert!(csp.contains(
            "connect-src ipc: http://ipc.localhost http://rd-screen.localhost rd-screen:"
        ));
        assert!(!csp.contains("connect-src *"));
        assert!(csp.contains("base-uri http://rd-screen.localhost rd-screen:"));
        assert!(csp.contains("object-src 'none'"));

        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert!(capability.get("remote").is_none());
        assert_eq!(
            config.pointer("/app/security/capabilities/0"),
            Some(&serde_json::Value::String("default".into()))
        );
        assert_eq!(
            config.pointer("/bundle/windows/nsis/installerHooks"),
            Some(&serde_json::Value::String(
                "../../deploy/windows/installer-hooks.nsh".into()
            ))
        );
        assert_eq!(
            config
                .pointer("/bundle/resources")
                .and_then(|resources| resources
                    .get("../target/x86_64-pc-windows-msvc/release/rightdata-network-service.exe")),
            Some(&serde_json::Value::String(
                "rightdata-network-service.exe".into()
            ))
        );
    }
}
