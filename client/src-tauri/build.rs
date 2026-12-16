fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=restart.rs");
        let output =
            std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("restart.exe");
        let status = std::process::Command::new(std::env::var_os("RUSTC").unwrap())
            .args(["--edition=2024", "--target"])
            .arg(std::env::var_os("TARGET").unwrap())
            .args([
                "-C",
                "opt-level=s",
                "-C",
                "panic=abort",
                "-C",
                "strip=symbols",
                "restart.rs",
                "-o",
            ])
            .arg(output)
            .status()
            .expect("compile native update watcher");
        assert!(status.success(), "native update watcher build failed");
    }
    tauri_build::build()
}
