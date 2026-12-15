use anyhow::{Context, Result, ensure};
use minisign_verify::{PublicKey, Signature};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt},
    path::Path,
    process::Command,
    time::Duration,
};
use tokio::{io::AsyncReadExt, net::windows::named_pipe::NamedPipeServer, sync::Mutex};
use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    System::{
        Pipes::GetNamedPipeClientProcessId,
        Threading::{CREATE_NO_WINDOW, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    },
};

static INSTALL: Mutex<()> = Mutex::const_new(());
const PUBLIC_KEY: &str = include_str!("../../update-public-key.pub");
const LIMIT: u64 = 256 * 1024 * 1024;

fn version(s: &str) -> Result<[u32; 3]> {
    let mut parts = s.split('.');
    let mut out = [0; 3];
    for n in &mut out {
        let field = parts.next().context("缺少版本号")?;
        *n = field.parse()?;
        ensure!(n.to_string() == field, "无效版本号");
    }
    ensure!(parts.next().is_none(), "无效版本号");
    Ok(out)
}

fn signature_for(raw: &str, target: &str, current: &str) -> Result<Signature> {
    ensure!(version(target)? > version(current)?, "只允许向更高版本升级");
    let sig = Signature::decode(raw).context("升级签名格式错误")?;
    ensure!(
        sig.trusted_comment()
            == format!("version:{target}\tfile:RightData-{target}-windows-x64.exe\tprehashed"),
        "签名中的产品、平台或版本不匹配"
    );
    Ok(sig)
}

fn log(root: &Path, text: &str) {
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("upgrade.log"))
    {
        let _ = writeln!(f, "{} {text}", chrono::Utc::now().to_rfc3339());
    }
}

struct Stage(std::path::PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

// The SCM service never opens a caller-supplied path. The installer is created
// exclusively inside the SYSTEM/admin-only service directory.
async fn receive(pipe: &mut NamedPipeServer, req: &Value, root: &Path) -> Result<Stage> {
    let target = req["version"].as_str().context("缺少版本")?;
    let sig = signature_for(
        req["signature"].as_str().context("缺少签名")?,
        target,
        env!("CARGO_PKG_VERSION"),
    )?;
    let key = PublicKey::from_base64(PUBLIC_KEY.trim())?;
    let mut verifier = key.verify_stream(&sig)?;
    let mut remaining = req["size"].as_u64().context("缺少长度")?;
    ensure!((1..=LIMIT).contains(&remaining), "安装包大小无效");
    let path = root.join(format!("upgrade-{}.exe", uuid::Uuid::new_v4()));
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .share_mode(0)
        .open(&path)?;
    let stage = Stage(path);
    let mut file = tokio::fs::File::from_std(file);
    use tokio::io::AsyncWriteExt;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 65536];
    while remaining > 0 {
        let count = remaining.min(buf.len() as u64) as usize;
        let bytes = &mut buf[..count];
        pipe.read_exact(bytes).await?;
        verifier.update(bytes);
        hash.update(&*bytes);
        file.write_all(bytes).await?;
        remaining -= count as u64;
    }
    verifier.finalize().context("安装包签名验证失败")?;
    ensure!(
        Some(hex::encode(hash.finalize()).as_str()) == req["sha256"].as_str(),
        "安装包哈希不匹配"
    );
    file.flush().await?;
    file.sync_all().await?;
    drop(file.into_std().await);
    Ok(stage)
}

pub async fn handle(pipe: &mut NamedPipeServer, req: &Value) -> Result<()> {
    let root = crate::windows_service::update_root()?;
    let _guard = INSTALL.try_lock().context("已有升级正在执行")?;
    let mut pid = 0;
    // The pipe supplies the actual local process identity, never the request.
    ensure!(
        unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid) } != 0,
        "未能确认客户端进程"
    );
    let stage = tokio::time::timeout(Duration::from_secs(90), receive(pipe, req, root)).await??;
    let dir = std::env::current_exe()?
        .parent()
        .context("无法确定安装目录")?
        .to_owned();
    let target = req["version"].as_str().unwrap_or_default();
    let id = &req["id"];
    let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    ensure!(!process.is_null(), "无法等待客户端退出");
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    let process = unsafe { OwnedHandle::from_raw_handle(process) };
    log(root, &format!("verified version={target} client={pid}"));
    crate::control::write_frame(
        pipe,
        &json!({"v":1,"id":id,"ok":true,"data":{"verified":true}}),
    )
    .await?;
    // Do not install on disconnect, failed watcher startup or a cancelled handoff.
    ensure!(
        tokio::time::timeout(Duration::from_secs(20), pipe.read_u8()).await?? == 1,
        "客户端未确认安装"
    );
    let exited = tokio::task::spawn_blocking(move || unsafe {
        WaitForSingleObject(process.as_raw_handle(), 30000) == WAIT_OBJECT_0
    })
    .await?;
    if !exited {
        log(root, "aborted: client did not exit");
        return Ok(());
    }
    // NSIS takes /D as the last, unquoted argument. No /R: session 0 must
    // never launch the desktop application under the service account.
    let mut command = Command::new(&stage.0);
    command
        .current_dir(root)
        .args(["/S", "/UPDATE"])
        .creation_flags(CREATE_NO_WINDOW);
    let mut dest = std::ffi::OsString::from("/D=");
    dest.push(&dir);
    command.raw_arg(dest);
    match command.spawn() {
        Ok(child) => {
            log(
                root,
                &format!("install version={target} pid={}", child.id()),
            );
            // NSIS stops this service. The replacement service cleans up.
            std::thread::spawn(move || {
                let _stage = stage;
                let _lock = _guard;
                let mut child = child;
                log(
                    root,
                    &format!("installer returned before restart: {:?}", child.wait()),
                );
            });
        }
        Err(e) => log(root, &format!("installer failed to start: {e}")),
    }
    Ok(())
}

pub fn cleanup(root: &Path) {
    let mut busy = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for e in entries.flatten() {
            let name = e.file_name();
            if name
                .to_str()
                .and_then(|n| n.strip_prefix("upgrade-")?.strip_suffix(".exe"))
                .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
            {
                if fs::remove_file(e.path()).is_err() {
                    busy.push(e.path());
                }
            }
        }
    }
    // The new service starts before NSIS releases its executable. Retry only
    // the files seen at startup, never an upgrade being received later.
    if !busy.is_empty() {
        std::thread::spawn(move || {
            for _ in 0..12 {
                std::thread::sleep(Duration::from_secs(5));
                busy.retain(|path| fs::remove_file(path).is_err() && path.exists());
                if busy.is_empty() {
                    break;
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Public release sidecar, without the Windows executable or signing secret.
    const SIGNED: &str = r#"untrusted comment: RightData release signature
RURwA33SPXgEEGk2St09NFl5jd62UL5Wq1PwYyA4TntBEOsdc5Xd6179DCqRjQXmW9KgJc8Be8+fU/Clfh2XR4a5mmocuss5jwk=
trusted comment: version:0.1.12	file:RightData-0.1.12-windows-x64.exe	prehashed
b6Ae1EwGtLiTawUDFQt/FlqKFvpHYLCjoXwTi7DwYNb3+76/YEOScIEF/GssYI3Y5Mse7xu64JkXga5HNfeFCg==
"#;

    #[test]
    fn requires_strictly_newer_stable_version() {
        assert!(signature_for(SIGNED, "0.1.12", "0.1.11").is_ok());
        for current in ["0.1.12", "0.1.13", "1.0.0"] {
            assert!(signature_for(SIGNED, "0.1.12", current).is_err());
        }
        for malformed in ["1", "01.0.0", "1.2.3.4", "1.2.3-rc", "../1.0", "1.+2.3"] {
            assert!(version(malformed).is_err());
        }
    }

    #[test]
    fn rejects_substituted_product_platform_or_version() {
        assert!(signature_for(SIGNED, "0.1.13", "0.1.11").is_err());
        for raw in [
            SIGNED.replace("windows-x64", "macos-x64"),
            SIGNED.replace("RightData-", "RightDataServer-"),
        ] {
            assert!(signature_for(&raw, "0.1.12", "0.1.11").is_err());
        }
    }

    #[test]
    fn rejects_forged_metadata_and_tampered_bytes() {
        let key = PublicKey::from_base64(PUBLIC_KEY.trim()).unwrap();
        let sig = signature_for(SIGNED, "0.1.12", "0.1.11").unwrap();
        assert!(
            key.verify(b"not the signed installer", &sig, false)
                .is_err()
        );
        let forged = SIGNED.replace("0.1.12", "0.1.13");
        let sig = signature_for(&forged, "0.1.13", "0.1.12").unwrap();
        assert!(key.verify(b"tampered", &sig, false).is_err());
    }
}
