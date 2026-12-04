use crate::error::{ErrorKind, Result, TransportError};
use std::{
    fs::{self, OpenOptions},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const RESTART_ARGUMENT: &str = "--rightdata-update-id";

pub fn prepare_and_launch(
    archive: &Path,
    version: &str,
    log: &Path,
    bundle_id: &str,
) -> Result<u32> {
    let executable = std::env::current_exe()
        .and_then(fs::canonicalize)
        .map_err(|_| error("update_app_location", "无法定位当前 Mac 客户端"))?;
    let installed = executable
        .ancestors()
        .nth(3)
        .filter(|path| {
            path.extension().is_some_and(|extension| extension == "app")
                && executable
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|name| name == "MacOS")
        })
        .ok_or_else(|| error("update_app_location", "找不到当前应用的安装位置"))?;
    let parent = installed
        .parent()
        .ok_or_else(|| error("update_app_location", "找不到当前应用的安装目录"))?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    // Stage beside the installed app so the final moves stay on the same volume.
    let stage = parent.join(format!(".rightdata-update-{id}"));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&stage)
        .map_err(|_| {
            error(
                "update_install_location_read_only",
                "安装目录不可写。请将应用移到可写的应用程序目录",
            )
        })?;
    let result = (|| {
        let extracted = stage.join("extracted");
        fs::create_dir(&extracted).map_err(|_| error("update_stage_failed", "无法创建更新目录"))?;
        run(
            &mut Command::new("/usr/bin/tar")
                .args(["-xzf"])
                .arg(archive)
                .arg("-C")
                .arg(&extracted),
            log,
            "update_archive_invalid",
            "无法解包 Mac 更新",
        )?;
        let next = unpacked_bundle(&extracted)?;
        let plist = next.join("Contents/Info.plist");
        if plist_value(&plist, "CFBundleIdentifier")? != bundle_id
            || plist_value(&plist, "CFBundleShortVersionString")? != version
        {
            return Err(error(
                "update_bundle_mismatch",
                "应用标识或版本与更新清单不符",
            ));
        }
        run(
            &mut Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&next),
            log,
            "update_bundle_signature",
            "Mac 应用代码签名验证失败",
        )?;
        let helper = stage.join("apply.sh");
        fs::write(&helper, include_str!("macos-update.sh"))
            .map_err(|_| error("update_stage_failed", "无法写入更新脚本"))?;
        let marker = log.with_file_name(format!("{id}.ready"));
        let child = Command::new("/bin/sh")
            .arg(helper)
            .arg(std::process::id().to_string())
            .arg(installed)
            .arg(&next)
            .arg(&stage)
            .arg(log)
            .arg(&marker)
            .arg(&id)
            .arg(env!("CARGO_PKG_VERSION"))
            .arg(version)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| error("update_helper_failed", "无法启动 Mac 更新程序"))?;
        Ok(child.id())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

pub fn relaunch_id() -> Option<String> {
    let id = std::env::args_os()
        .collect::<Vec<_>>()
        .windows(2)
        .find(|pair| pair[0] == RESTART_ARGUMENT)
        .and_then(|pair| pair[1].to_str().map(str::to_owned))?;
    (id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(id)
}

pub fn mark_restarted(staging: &Path, id: &str) {
    let _ = fs::create_dir_all(staging);
    let marker = staging.join(format!("{id}.ready"));
    let part = staging.join(format!("{id}.ready.part"));
    if fs::write(&part, env!("CARGO_PKG_VERSION")).is_ok() {
        let _ = fs::rename(part, marker);
    }
}

fn unpacked_bundle(directory: &Path) -> Result<PathBuf> {
    let failure = || error("update_archive_invalid", "更新档案缺少唯一的 Mac 应用");
    let mut entries = fs::read_dir(directory).map_err(|_| failure())?;
    let entry = entries.next().ok_or_else(failure)?.map_err(|_| failure())?;
    if entries.next().is_some()
        || !entry.file_type().map_err(|_| failure())?.is_dir()
        || !entry.path().extension().is_some_and(|ext| ext == "app")
    {
        return Err(failure());
    }
    Ok(entry.path())
}

fn plist_value(plist: &Path, field: &str) -> Result<String> {
    let value = Command::new("/usr/bin/plutil")
        .args(["-extract", field, "raw", "-o", "-"])
        .arg(plist)
        .output()
        .map_err(|_| error("update_plist_invalid", "无法读取更新应用信息"))?;
    if !value.status.success() {
        return Err(error("update_plist_invalid", "更新应用信息不完整"));
    }
    Ok(String::from_utf8_lossy(&value.stdout).trim().to_string())
}

fn run(command: &mut Command, log: &Path, code: &'static str, message: &'static str) -> Result<()> {
    let stderr = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());
    let status = command
        .stdout(Stdio::null())
        .stderr(stderr)
        .status()
        .map_err(|_| error(code, message))?;
    if !status.success() {
        return Err(error(code, message));
    }
    Ok(())
}

fn error(code: &'static str, message: &'static str) -> TransportError {
    TransportError::new(ErrorKind::Storage, code, message)
}
