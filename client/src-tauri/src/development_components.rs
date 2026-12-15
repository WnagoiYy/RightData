use super::{invalid, io_error, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tokio::io::AsyncWriteExt;

pub const VERSION: &str = "2.0.1";
pub const LIB: &str = if cfg!(windows) {
    "duckdb.dll"
} else {
    "libduckdb.dylib"
};
const CORE: &str = if cfg!(windows) {
    "b20c708edfa245f313701d2a97be5c04d4c8fa1a12ae685d0db5f354fcff665d"
} else {
    "270992f348b56ed12d8aae1c42061dc2db00f333b639a77e0dcd2dc21f74e164"
};
const PLATFORM: &str = if cfg!(windows) {
    "windows_amd64"
} else if cfg!(target_arch = "aarch64") {
    "osx_arm64"
} else {
    "osx_amd64"
};
const EXCEL: &str = if cfg!(windows) {
    "3f253be3c4be9768a8aa56417725dc215ea696f188eee2bc26abea30fa441274"
} else if cfg!(target_arch = "aarch64") {
    "b84b926e241125df9e8b23471b758f12e1d578f77aa07002037032d96827e2b0"
} else {
    "c4fc27b359b1696df1fdc86165ce84bdfe99ef47d0900a38002be33359d23ea2"
};
static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn valid(path: &Path, hash: &str) -> bool {
    fs::File::open(path).is_ok_and(|mut f| {
        let mut h = Sha256::new();
        std::io::copy(&mut f, &mut h).is_ok() && hex::encode(h.finalize()) == hash
    })
}
pub(super) fn verify_core(path: &Path) -> Result<()> {
    if !valid(path, CORE) {
        return Err(invalid("DuckDB 驱动版本或完整性校验失败"));
    }
    Ok(())
}
fn unpack(bytes: Vec<u8>, core: bool) -> Result<Vec<u8>> {
    let mut result = vec![];
    let decoder = flate2::read::GzDecoder::new(bytes.as_slice());
    if core {
        let mut archive = tar::Archive::new(decoder);
        for entry in archive.entries().map_err(io_error)? {
            let mut entry = entry.map_err(io_error)?;
            if entry.header().entry_type().is_file()
                && entry.path().map_err(io_error)?.as_ref() == Path::new(LIB)
            {
                if entry.size() > 160 << 20 {
                    return Err(invalid("DuckDB 驱动超出大小限制"));
                }
                entry.read_to_end(&mut result).map_err(io_error)?;
                return Ok(result);
            }
        }
        return Err(invalid("组件包中缺少 DuckDB 驱动"));
    } else {
        decoder
            .take(64 << 20)
            .read_to_end(&mut result)
            .map_err(io_error)?;
    }
    Ok(result)
}
fn install_archive(path: &Path, core: bool, hash: &str, bytes: Vec<u8>) -> Result<bool> {
    let Ok(data) = unpack(bytes, core) else { return Ok(false) };
    if hex::encode(Sha256::digest(&data)) != hash { return Ok(false) }
    let staging = path.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    let result = fs::write(&staging, data).and_then(|_| fs::rename(&staging, path));
    if let Err(err) = result {
        let _ = fs::remove_file(&staging);
        return Err(io_error(err));
    }
    Ok(true)
}

async fn install(path: &Path, core: bool) -> Result<()> {
    let hash = if core { CORE } else { EXCEL };
    if valid(path, hash) {
        return Ok(());
    }
    let asset = if cfg!(windows) {
        "duckdb-shared-libs-windows-amd64.tar.gz"
    } else {
        "duckdb-shared-libs-osx-universal.tar.gz"
    };
    let name = if core {
        asset.to_owned()
    } else {
        format!("{PLATFORM}-excel.duckdb_extension.gz")
    };
    // Local builds can use verified release archives even when the mirror is offline.
    #[cfg(debug_assertions)]
    if let Ok(bytes) = fs::read(Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../deploy/artifacts/rightdata-updates/components/duckdb").join(VERSION).join(&name))
        && install_archive(path, core, hash, bytes)? {
        return Ok(());
    }
    let official = if core {
        format!("https://github.com/duckdb/duckdb/releases/download/v{VERSION}/{asset}")
    } else {
        format!("https://extensions.duckdb.org/v{VERSION}/{PLATFORM}/excel.duckdb_extension.gz")
    };
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .timeout(std::time::Duration::from_secs(150))
        .build()
        .map_err(io_error)?;
    for url in [
        format!("https://39.106.128.14/rightdata-updates/components/duckdb/{VERSION}/{name}"),
        official,
    ] {
        let Ok(response) = client
            .get(&url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
        else {
            continue;
        };
        let Ok(bytes) = response.bytes().await else {
            continue;
        };
        if install_archive(path, core, hash, bytes.to_vec())? {
            return Ok(());
        }
    }
    Err(invalid(format!(
        "无法下载或校验 {name}，请检查网络或离线放入 {}",
        path.display()
    )))
}
pub(super) async fn ensure(root: &Path, excel: bool) -> Result<()> {
    if !cfg!(any(
        all(windows, target_arch = "x86_64"),
        target_os = "macos"
    )) {
        return Err(invalid("当前平台没有匹配的 DuckDB 驱动"));
    }
    let _lock = INSTALL.lock().await;
    fs::create_dir_all(root.join("extensions")).map_err(io_error)?;
    install(&root.join(LIB), true).await?;
    if excel {
        install(&root.join("extensions/excel.duckdb_extension"), false).await?
    }
    Ok(())
}
struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) async fn run(root: &Path, mut input: Value) -> Result<Value> {
    let temp = Temp(root.join(format!("run-{}", uuid::Uuid::new_v4())));
    fs::create_dir(&temp.0).map_err(io_error)?;
    input["root"] = json!(root);
    input["temp"] = json!(temp.0);
    let mut cmd = tokio::process::Command::new(std::env::current_exe().map_err(io_error)?);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    use std::process::Stdio;
    let mut child = cmd
        .arg("--rd-sql-worker")
        .current_dir(&temp.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(io_error)?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| invalid("无法启动 SQL 工作进程"))?;
    stdin
        .write_all(&serde_json::to_vec(&input).map_err(io_error)?)
        .await
        .map_err(io_error)?;
    drop(stdin);
    drop(input);
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(600),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| invalid("SQL 执行超时"))?
    .map_err(io_error)?;
    if !output.status.success() {
        return Err(invalid("SQL 工作进程异常退出"));
    }
    let mut data: Value = serde_json::from_slice(&output.stdout).map_err(io_error)?;
    if let Some(result) = data.get_mut("Ok") {
        Ok(result.take())
    } else {
        Err(invalid(
            data["Err"]["message"].as_str().unwrap_or("SQL 执行失败"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn prepare_local_runtime() {
        let Ok(dir) = std::env::var("RD_DUCKDB_TEST") else {return};
        if !cfg!(debug_assertions) || std::env::var_os("RD_DUCKDB_ARCHIVES").is_none() {return}
        let root = Path::new(&dir).join(uuid::Uuid::new_v4().to_string());
        ensure(&root,true).await.unwrap();
        let path = root.join(LIB);
        let timestamp = fs::metadata(&path).unwrap().modified().unwrap();
        ensure(&root,true).await.unwrap();
        assert_eq!(timestamp,fs::metadata(&path).unwrap().modified().unwrap());
        assert!(valid(&root.join("extensions/excel.duckdb_extension"),EXCEL));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn verify_release_archives() {
        let Ok(dir) = std::env::var("RD_DUCKDB_ARCHIVES") else {
            return;
        };
        for (file, core, hash) in [
            (
                if cfg!(windows) {
                    "duckdb-shared-libs-windows-amd64.tar.gz"
                } else {
                    "duckdb-shared-libs-osx-universal.tar.gz"
                }
                .to_string(),
                true,
                CORE,
            ),
            (
                format!("{PLATFORM}-excel.duckdb_extension.gz"),
                false,
                EXCEL,
            ),
        ] {
            let bytes = fs::read(Path::new(&dir).join(file)).unwrap();
            assert_eq!(
                hex::encode(Sha256::digest(unpack(bytes, core).unwrap())),
                hash
            );
        }
    }
}
