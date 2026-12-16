use std::{
    env,
    fs::OpenOptions,
    io::{self, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    process::Command,
    ptr, thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
type Handle = *mut std::ffi::c_void;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        path: *mut u16,
        len: *mut u32,
    ) -> i32;
    fn WaitForSingleObject(process: Handle, timeout: u32) -> u32;
}
#[link(name = "version")]
unsafe extern "system" {
    fn GetFileVersionInfoSizeW(path: *const u16, unused: *mut u32) -> u32;
    fn GetFileVersionInfoW(path: *const u16, unused: u32, len: u32, data: *mut u8) -> i32;
    fn VerQueryValueW(
        data: *const u8,
        key: *const u16,
        value: *mut *const u32,
        len: *mut u32,
    ) -> i32;
}
#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenSCManagerW(machine: *const u16, db: *const u16, access: u32) -> Handle;
    fn OpenServiceW(manager: Handle, name: *const u16, access: u32) -> Handle;
    fn QueryServiceStatus(service: Handle, status: *mut u32) -> i32;
    fn CloseServiceHandle(handle: Handle) -> i32;
}
fn running() -> bool {
    let name: Vec<u16> = "RightDataNetwork\0".encode_utf16().collect();
    // SC_MANAGER_CONNECT and SERVICE_QUERY_STATUS only.
    unsafe {
        let scm = OpenSCManagerW(ptr::null(), ptr::null(), 1);
        if scm.is_null() {
            return false;
        }
        let svc = OpenServiceW(scm, name.as_ptr(), 4);
        CloseServiceHandle(scm);
        if svc.is_null() {
            return false;
        }
        let mut status = [0u32; 7];
        let ok = QueryServiceStatus(svc, status.as_mut_ptr()) != 0 && status[1] == 4;
        CloseServiceHandle(svc);
        ok
    }
}
fn installed(path: &Path) -> Option<String> {
    let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    unsafe {
        let n = GetFileVersionInfoSizeW(path.as_ptr(), ptr::null_mut());
        if n == 0 || n > 4 * 1024 * 1024 {
            return None;
        }
        let mut buf = vec![0u8; n as usize];
        if GetFileVersionInfoW(path.as_ptr(), 0, n, buf.as_mut_ptr()) == 0 {
            return None;
        }
        let mut p = ptr::null();
        let mut len = 0;
        if VerQueryValueW(buf.as_ptr(), [92, 0].as_ptr(), &mut p, &mut len) == 0
            || len < 52
            || p.is_null()
        {
            return None;
        }
        // VS_FIXEDFILEINFO.dwProductVersionMS / LS
        let ms = p.add(4).read_unaligned();
        let ls = p.add(5).read_unaligned();
        Some(format!("{}.{}.{}", ms >> 16, ms & 65535, ls >> 16))
    }
}
fn run(version: &str, log: impl Fn(&str)) -> io::Result<()> {
    let pid = env::args()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .ok_or(io::ErrorKind::InvalidInput)?;
    // Bind the restart to the actual process image, never an externally supplied path.
    let raw = unsafe { OpenProcess(0x100000 | 0x1000, 0, pid) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut len)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let exe = PathBuf::from(std::ffi::OsString::from_wide(&path[..len as usize]));
    if exe.file_name() != Some(std::ffi::OsStr::new("client.exe")) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let original = installed(&exe);
    if original.is_none() {
        return Err(io::Error::other("unknown client version"));
    }
    writeln!(io::stdout(), "ready")?;
    io::stdout().flush()?;
    if unsafe { WaitForSingleObject(process.as_raw_handle(), 35000) } != 0 {
        return Err(io::Error::other("parent did not exit"));
    }
    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        thread::sleep(Duration::from_millis(500));
        let current = installed(&exe);
        let expired = Instant::now() >= deadline;
        let updated = current.as_deref() == Some(version);
        if (updated || (expired && current == original)) && running() {
            let mut cmd = Command::new(&exe);
            cmd.current_dir(exe.parent().unwrap());
            if !updated {
                cmd.env("RIGHTDATA_SKIP_FAILED_UPDATE", "1");
            }
            match cmd.spawn() {
                Ok(child) => {
                    log(&format!(
                        "{} pid={}",
                        if updated {
                            "service_update_restarted"
                        } else {
                            "service_update_recovery"
                        },
                        child.id()
                    ));
                    return Ok(());
                }
                Err(e) if expired => return Err(e),
                Err(_) => {}
            }
        }
        if expired {
            return Err(io::Error::other("installer or service timed out"));
        }
    }
}
fn main() {
    let version = env::args().nth(2).unwrap_or_default();
    if version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        std::process::exit(1)
    }
    let path = env::current_exe().unwrap().with_file_name("update.log");
    let log = |event: &str| {
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(
                file,
                "unix_ms={} {event} version={version} helper=native",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
            );
        }
    };
    if let Err(e) = run(&version, log) {
        log(&format!("restart_failed error={e}"));
        std::process::exit(1)
    }
}
