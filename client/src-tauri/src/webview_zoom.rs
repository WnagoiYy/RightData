use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    rc::Rc,
};
use tauri::{Manager, Webview};
use webview2_com::{
    AcceleratorKeyPressedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, ICoreWebView2Controller,
    },
    NavigationCompletedEventHandler, NavigationStartingEventHandler, ZoomFactorChangedEventHandler,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, VK_0, VK_CONTROL, VK_MENU, VK_NUMPAD0,
};

fn preference(root: &Path, online: bool, url: &url::Url) -> Option<PathBuf> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?;
    let key = if online {
        hex::encode(Sha256::digest(host.trim_end_matches('.').as_bytes()))
    } else {
        "dacp".to_owned()
    };
    Some(root.join(key))
}

fn read(path: &Path) -> f64 {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|v| (0.25..=5.0).contains(v))
        .unwrap_or(1.0)
}

fn save(path: &Path, factor: f64) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, factor.to_string())
}

// WebView2 callbacks run on the owning UI thread. Keep the controller out of
// captured state so closing a child also releases its event handlers.
#[derive(Default)]
struct Page {
    path: Option<PathBuf>,
    factor: f64,
    navigating: bool,
}

impl Page {
    fn remember(&mut self, factor: f64) -> bool {
        let Some(path) = &self.path else { return false };
        if self.navigating || (factor - self.factor).abs() < 0.0001 {
            return false;
        }
        self.factor = factor;
        if let Err(error) = save(path, factor) {
            eprintln!("WebView zoom save failed: {error}");
        }
        true
    }
}

pub fn attach(view: &Webview, root: PathBuf, online: bool) -> tauri::Result<()> {
    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    view.with_webview(move |platform| {
        if let Err(error) = install(platform.controller(), root, online, app, label) {
            eprintln!("WebView zoom initialization failed: {error}");
        }
    })
}

fn install(
    controller: ICoreWebView2Controller,
    root: PathBuf,
    online: bool,
    app: tauri::AppHandle,
    label: String,
) -> windows_core::Result<()> {
    let page = Rc::new(RefCell::new(Page::default()));
    let mut token = 0;
    // SAFETY: the controller and callbacks stay on the WebView2 apartment.
    unsafe {
        let web = controller.CoreWebView2()?;
        let pending = page.clone();
        web.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let mut cancelled = windows_core::BOOL::default();
                if let Some(args) = args {
                    args.Cancel(&mut cancelled)?;
                }
                if !cancelled.as_bool() {
                    pending.borrow_mut().navigating = true;
                }
                Ok(())
            })),
            &mut token,
        )?;

        // A cancelled navigation or download can leave the original document active.
        let completed = page.clone();
        web.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                completed.borrow_mut().navigating = false;
                Ok(())
            })),
            &mut token,
        )?;
        let current = page.clone();
        let handle = app.clone();
        let name = label.clone();
        web.add_ContentLoading(
            &webview2_com::ContentLoadingEventHandler::create(Box::new(move |web, _| {
                let Some(web) = web else { return Ok(()) };
                let mut source = windows_core::PWSTR::null();
                web.Source(&mut source)?;
                let path = url::Url::parse(&webview2_com::take_pwstr(source))
                    .ok()
                    .and_then(|url| preference(&root, online, &url));
                let factor = path.as_deref().map(read).unwrap_or(1.0);
                *current.borrow_mut() = Page {
                    path,
                    factor,
                    navigating: false,
                };
                if let Some(view) = handle.get_webview(&name) {
                    let _ = view.set_zoom(factor);
                }
                Ok(())
            })),
            &mut token,
        )?;

        let handle = app.clone();
        let name = label.clone();
        let changed = page.clone();
        controller.add_ZoomFactorChanged(
            &ZoomFactorChangedEventHandler::create(Box::new(move |sender, _| {
                let Some(sender) = sender else { return Ok(()) };
                let mut factor = 1.0;
                sender.ZoomFactor(&mut factor)?;
                if !changed.borrow_mut().remember(factor) {
                    return Ok(());
                }
                if let Some(view) = handle.get_webview(&name) {
                    indicate(&view, factor);
                }
                Ok(())
            })),
            &mut token,
        )?;

        // Native Ctrl+0 resets to the host-set default, which may be a saved 80%.
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut key = 0;
                let mut kind = Default::default();
                args.VirtualKey(&mut key)?;
                args.KeyEventKind(&mut kind)?;
                if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && matches!(key as u16, VK_0 | VK_NUMPAD0)
                    && GetKeyState(VK_CONTROL.into()) < 0
                    && GetKeyState(VK_MENU.into()) >= 0
                {
                    args.SetHandled(true)?;
                    page.borrow_mut().remember(1.0);
                    // Accelerator events block synchronous browser calls until return.
                    if let Some(view) = app.get_webview(&label) {
                        tauri::async_runtime::spawn(async move {
                            let _ = view.set_zoom(1.0);
                            indicate(&view, 1.0);
                        });
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

fn indicate(view: &Webview, factor: f64) {
    let percent = (factor * 100.0).round() as u32;
    let _ =
        view.eval(include_str!("zoom-indicator.js").replace("__PERCENT__", &percent.to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_is_independent_and_survives_navigation_and_reset() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime")
            .join(format!("zoom-{}", uuid::Uuid::new_v4()));
        let key = |online, url: &str| preference(&root, online, &url.parse().unwrap());
        assert!(key(true, "about:blank").is_none());
        let dacp = key(false, "https://a.example/query").unwrap();
        let first = key(true, "https://a.example/query").unwrap();
        let second = key(true, "https://b.example/").unwrap();
        assert_eq!(
            Some(first.clone()),
            key(true, "http://A.example:8080/other?q=1")
        );
        assert_eq!(read(&first), 1.0);
        save(&dacp, 0.8).unwrap();
        let mut page = Page {
            path: Some(first.clone()),
            factor: 1.0,
            navigating: false,
        };
        assert!(page.remember(1.25));
        page.navigating = true;
        assert!(!page.remember(1.0));
        assert_eq!(read(&first), 1.25);
        assert_eq!(read(&second), 1.0);
        page.navigating = false;
        assert!(page.remember(1.0));
        assert_eq!(read(&first), 1.0);
        assert_eq!(read(&dacp), 0.8);
        fs::write(&second, "NaN").unwrap();
        assert_eq!(read(&second), 1.0);
        fs::remove_dir_all(root).unwrap();
    }
}
