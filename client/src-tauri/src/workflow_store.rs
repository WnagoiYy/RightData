//! Incremental, recoverable workflow journal. One lock serializes reads, commits and cache replacement.
use crate::error::{Result, TransportError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Store {
    #[serde(default)]
    pub jobs: Vec<Value>,
    #[serde(default)]
    pub runs: Vec<Value>,
}

#[derive(Default, Serialize, Deserialize)]
struct Changes {
    upsert: Vec<Value>,
    remove: Vec<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Delta {
    journal_version: u8,
    jobs: Changes,
    runs: Changes,
}

impl Changes {
    fn is_empty(&self) -> bool {
        self.upsert.is_empty() && self.remove.is_empty()
    }
}

impl Delta {
    pub fn job(&mut self, job: Value) {
        self.jobs.upsert.push(job);
    }

    pub fn delete_job(&mut self, id: &str) {
        self.jobs.remove.push(id.to_owned());
    }

    pub fn run(&mut self, run: Value) {
        self.runs.upsert.push(run);
    }
}

struct Cached {
    path: PathBuf,
    length: u64,
    modified: Option<SystemTime>,
    valid_length: u64,
    snapshot_length: u64,
    store: Store,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);
const COMPACT_BYTES: u64 = 4 * 1024 * 1024;

fn error(e: impl std::fmt::Display) -> TransportError {
    TransportError::storage(e.to_string())
}
fn id(value: &Value) -> &str {
    value.get("id").and_then(Value::as_str).unwrap_or("")
}
#[cfg(test)]
fn changes(before: &[Value], after: &[Value]) -> Changes {
    let previous: BTreeMap<_, _> = before.iter().map(|v| (id(v), v)).collect();
    let current: BTreeMap<_, _> = after.iter().map(|v| (id(v), v)).collect();
    Changes {
        upsert: after
            .iter()
            .filter(|v| previous.get(id(v)) != Some(v))
            .cloned()
            .collect(),
        remove: before
            .iter()
            .filter(|v| !current.contains_key(id(v)))
            .map(|v| id(v).to_owned())
            .collect(),
    }
}
fn apply(values: &mut Vec<Value>, changes: Changes) {
    if changes.is_empty() {
        return;
    }
    if !changes.remove.is_empty() {
        values.retain(|v| !changes.remove.iter().any(|removed| removed == id(v)));
    }
    if changes.upsert.len() <= 2 {
        for value in changes.upsert {
            if let Some(slot) = values.iter_mut().rev().find(|v| id(v) == id(&value)) {
                *slot = value;
            } else {
                values.push(value);
            }
        }
        return;
    }
    let mut indices: BTreeMap<String, usize> = values
        .iter()
        .enumerate()
        .map(|(i, v)| (id(v).to_owned(), i))
        .collect();
    for value in changes.upsert {
        if let Some(&index) = indices.get(id(&value)) {
            values[index] = value;
        } else {
            indices.insert(id(&value).to_owned(), values.len());
            values.push(value);
        }
    }
}

fn load(path: PathBuf, length: u64, modified: Option<SystemTime>) -> Result<Cached> {
    let bytes = if length == 0 {
        Vec::new()
    } else {
        fs::read(&path).map_err(error)?
    };
    let mut cached = Cached {
        path,
        length,
        modified,
        valid_length: 0,
        snapshot_length: 0,
        store: Store::default(),
    };
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if !line.ends_with(b"\n") {
            break;
        }
        cached.valid_length += line.len() as u64;
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        let record: Value =
            serde_json::from_slice(line).map_err(|_| error("本机流程日志损坏，已停止写入"))?;
        if let Some(version) = record.get("journal_version") {
            if version.as_u64() != Some(2) {
                return Err(error("无法读取此版本的流程日志"));
            }
            let delta: Delta = serde_json::from_value(record).map_err(error)?;
            apply(&mut cached.store.jobs, delta.jobs);
            apply(&mut cached.store.runs, delta.runs);
        } else {
            cached.store = serde_json::from_value(record).map_err(error)?;
            cached.snapshot_length = line.len() as u64;
        }
    }
    Ok(cached)
}

// Never remove the destination first: a failed replacement leaves the durable old journal intact.
#[cfg(windows)]
fn replace(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
    }
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: NUL-terminated UTF-16 buffers remain valid throughout the call.
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0x1 | 0x8) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}
#[cfg(not(windows))]
fn replace(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::rename(source, destination)
}

fn compact(root: &Path, store: &Store) -> Result<u64> {
    let mut encoded = serde_json::to_vec(store).map_err(error)?;
    encoded.push(b'\n');
    let temporary = root.join("workflows.journal.compacting");
    let result = (|| {
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        drop(file);
        replace(&temporary, &root.join("workflows.journal"))?;
        #[cfg(unix)]
        fs::File::open(root)?.sync_all()?;
        Ok::<_, std::io::Error>(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(error)?;
    Ok(encoded.len() as u64)
}

fn with_cache<T>(root: &Path, op: impl FnOnce(&mut Cached) -> Result<T>) -> Result<T> {
    let path = root.join("workflows.journal");
    let mut cache = CACHE.lock().map_err(error)?;
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => Some(metadata),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(error(e)),
    };
    let length = metadata.as_ref().map_or(0, |m| m.len());
    let modified = metadata.as_ref().and_then(|m| m.modified().ok());
    if !cache
        .as_ref()
        .is_some_and(|c| c.path == path && c.length == length && c.modified == modified)
    {
        *cache = Some(load(path, length, modified)?);
    }
    let result = op(cache.as_mut().unwrap());
    // A failed append or atomic replacement must be re-read from disk before
    // the next operation. Never publish a partially updated snapshot.
    if result.is_err() {
        *cache = None;
    }
    result
}

pub(super) fn read<T>(root: &Path, op: impl FnOnce(&Store) -> T) -> Result<T> {
    with_cache(root, |cached| Ok(op(&cached.store)))
}

pub(super) fn change<T>(
    root: &Path,
    op: impl FnOnce(&Store, &mut Delta) -> Result<T>,
) -> Result<T> {
    with_cache(root, |cached| {
        let mut delta = Delta {
            journal_version: 2,
            jobs: Changes::default(),
            runs: Changes::default(),
        };
        let result = op(&cached.store, &mut delta)?;
        if delta.jobs.is_empty() && delta.runs.is_empty() {
            return Ok(result);
        }
        fs::create_dir_all(root).map_err(error)?;
        let compact_now = cached.valid_length == 0
            || (cached.valid_length >= COMPACT_BYTES
                && cached.valid_length >= cached.snapshot_length.saturating_mul(2));
        if !compact_now {
            let mut encoded = serde_json::to_vec(&delta).map_err(error)?;
            encoded.push(b'\n');
            let mut file = OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&cached.path)
                .map_err(error)?;
            if cached.valid_length != cached.length {
                file.set_len(cached.valid_length).map_err(error)?;
            }
            file.seek(SeekFrom::End(0)).map_err(error)?;
            file.write_all(&encoded)
                .and_then(|_| file.sync_all())
                .map_err(error)?;
            cached.valid_length += encoded.len() as u64;
        }
        apply(&mut cached.store.jobs, delta.jobs);
        apply(&mut cached.store.runs, delta.runs);
        if compact_now {
            cached.valid_length = compact(root, &cached.store)?;
            cached.snapshot_length = cached.valid_length;
        }
        let metadata = fs::metadata(&cached.path).map_err(error)?;
        cached.length = metadata.len();
        cached.modified = metadata.modified().ok();
        Ok(result)
    })
}

#[cfg(test)]
pub(super) fn read_store(root: &Path) -> Result<Store> {
    read(root, Clone::clone)
}

#[cfg(test)]
pub(super) fn write_store(root: &Path, store: &Store) -> Result<()> {
    change(root, |prior, delta| {
        delta.jobs = changes(&prior.jobs, &store.jobs);
        delta.runs = changes(&prior.runs, &store.runs);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn root() -> PathBuf {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/runtime/workflow-journal")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&path).unwrap();
        path
    }
    #[test]
    fn incremental_updates_keep_history_and_recover_truncated_tail() {
        let root = root();
        let mut store = Store {
            jobs: vec![json!({"id":"flow"})],
            runs: (0..100)
                .map(|i| json!({"id":i.to_string(),"data":"x".repeat(1000)}))
                .collect(),
        };
        write_store(&root, &store).unwrap();
        let initial_size = fs::metadata(root.join("workflows.journal")).unwrap().len();
        for count in 0..20 {
            store.runs[99]["step"] = json!(count);
            write_store(&root, &store).unwrap();
        }
        assert!(fs::metadata(root.join("workflows.journal")).unwrap().len() < initial_size * 2);
        OpenOptions::new()
            .append(true)
            .open(root.join("workflows.journal"))
            .unwrap()
            .write_all(b"{partial")
            .unwrap();
        assert_eq!(read_store(&root).unwrap().runs, store.runs);
        store.jobs.clear();
        write_store(&root, &store).unwrap();
        assert!(read_store(&root).unwrap().jobs.is_empty());
        // A new process must reconstruct the same complete history without the cache.
        *CACHE.lock().unwrap() = None;
        assert_eq!(read_store(&root).unwrap().runs, store.runs);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn legacy_journal_compacts_without_losing_runs() {
        let root = root();
        let store = Store {
            jobs: vec![],
            runs: vec![json!({"id":"old","log":"x".repeat(80000)})],
        };
        let mut line = serde_json::to_vec(&store).unwrap();
        line.push(b'\n');
        let mut old = Vec::new();
        for _ in 0..60 {
            old.extend(&line);
        }
        fs::write(root.join("workflows.journal"), old).unwrap();
        fs::write(
            root.join("workflows.journal.compacting"),
            b"incomplete prior compaction",
        )
        .unwrap();
        let mut restored = read_store(&root).unwrap();
        restored.runs.push(json!({"id":"new"}));
        write_store(&root, &restored).unwrap();
        assert!(fs::metadata(root.join("workflows.journal")).unwrap().len() < 100000);
        *CACHE.lock().unwrap() = None;
        assert_eq!(read_store(&root).unwrap().runs, restored.runs);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_atomic_replace_keeps_destination() {
        let root = root();
        let target = root.join("workflows.journal");
        fs::write(&target, b"previous durable data").unwrap();
        assert!(replace(&root.join("missing"), &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"previous durable data");
        fs::remove_dir_all(root).unwrap();
    }
}
