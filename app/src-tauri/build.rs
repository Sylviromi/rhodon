fn main() {
    // the build's commit, so the app can tell when origin/main has moved on; RHODON_COMMIT overrides it
    let head = std::env::var("RHODON_COMMIT").ok().or_else(|| {
        let o = std::process::Command::new("git").args(["rev-parse", "HEAD"]).output().ok().filter(|o| o.status.success())?;
        Some(String::from_utf8_lossy(&o.stdout).trim().to_string())
    });
    println!("cargo:rustc-env=RHODON_COMMIT={}", head.unwrap_or_default());
    println!("cargo:rerun-if-env-changed=RHODON_COMMIT");
    println!("cargo:rerun-if-changed=../../.git/HEAD");
    println!("cargo:rerun-if-changed=../../.git/refs/heads");
    tauri_build::build()
}
