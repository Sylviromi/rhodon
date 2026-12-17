// The default sync server and its vault-creation secret stay out of the (public) source: they come
// from RHODON_SERVER / RHODON_SERVER_SECRET, or else ~/.config/rhodon/server.env (KEY=value lines).
// Without either, builds have no default server and vaults stay local until joined to one.
fn main() {
    let file = std::env::var("HOME").map(|h| format!("{h}/.config/rhodon/server.env")).unwrap_or_default();
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    let get = |key: &str| {
        std::env::var(key).ok().or_else(|| text.lines().find_map(|l| l.trim().strip_prefix(key)?.strip_prefix('=').map(|v| v.trim().to_string()))).unwrap_or_default()
    };
    println!("cargo:rustc-env=RHODON_DEFAULT_SERVER={}", get("RHODON_SERVER"));
    println!("cargo:rustc-env=RHODON_DEFAULT_SECRET={}", get("RHODON_SERVER_SECRET"));
    println!("cargo:rerun-if-changed={file}");
    println!("cargo:rerun-if-env-changed=RHODON_SERVER");
    println!("cargo:rerun-if-env-changed=RHODON_SERVER_SECRET");
}
