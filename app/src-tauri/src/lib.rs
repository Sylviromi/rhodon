use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rhodon_core::{local, run as run_sync, Cmd, Event, Shared, Vault};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

#[derive(Default)]
struct AppState {
    h: tokio::sync::Mutex<Option<Handle>>,
    net: std::sync::Mutex<Option<serde_json::Value>>,
    launch: std::sync::Mutex<Option<PathBuf>>,
    loose: std::sync::Mutex<Option<PathBuf>>,
    // wrong PINs so far and when the next try is allowed
    pin_fails: std::sync::Mutex<(u32, Option<std::time::Instant>)>,
}

struct Handle {
    v: Shared,
    cmds: UnboundedSender<Cmd>,
    tasks: Vec<tauri::async_runtime::JoinHandle<()>>,
}

type R<T> = Result<T, String>;
fn e<E: std::fmt::Display>(x: E) -> String {
    format!("{x:#}")
}

fn last_vault_file(app: &AppHandle) -> Option<PathBuf> {
    let d = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&d).ok()?;
    Some(d.join("last_vault"))
}

fn vaults_file(app: &AppHandle) -> Option<PathBuf> {
    Some(last_vault_file(app)?.with_file_name("vaults"))
}

fn known_vaults(app: &AppHandle) -> Vec<String> {
    let s = vaults_file(app).and_then(|f| std::fs::read_to_string(f).ok()).unwrap_or_default();
    s.lines().filter(|l| !l.is_empty()).map(String::from).collect()
}

fn remember_vault(app: &AppHandle, path: &Path) {
    let mut all = known_vaults(app);
    let p = path.to_string_lossy().to_string();
    if !all.contains(&p) {
        all.push(p);
        if let Some(f) = vaults_file(app) {
            let _ = std::fs::write(f, all.join("\n"));
        }
    }
}

async fn start(app: &AppHandle, st: &AppState, mut vault: Vault) -> R<()> {
    let mut changes = vault.take_changes().ok_or("vault already started")?;
    vault.set_server(Some(rhodon_core::SERVER.into()), Some(rhodon_core::SECRET.into())).map_err(e)?;
    let has_server = vault.meta.server.is_some();
    let path = vault.dir.clone();
    let v = vault.shared();
    let (cmds, crx) = unbounded_channel::<Cmd>();

    let mut tasks = vec![];
    let a = app.clone();
    let ev = v.clone();
    tasks.push(tauri::async_runtime::spawn(async move {
        while let Some((id, u)) = changes.recv().await {
            if ev.lock().await.is_blob(&id) {
                let _ = a.emit("attachment", ());
                continue;
            }
            let _ = a.emit("doc-update", json!({ "id": id, "update": B64.encode(u) }));
        }
    }));
    let lv = v.clone();
    let lc = cmds.clone();
    tasks.push(tauri::async_runtime::spawn(async move {
        if let Err(err) = local(lv, lc).await {
            eprintln!("local engine stopped: {err:#}");
        }
    }));
    if has_server {
        let (etx, mut erx) = unbounded_channel::<Event>();
        tasks.push(tauri::async_runtime::spawn(run_sync(v.clone(), etx, crx)));
        let a = app.clone();
        tasks.push(tauri::async_runtime::spawn(async move {
            while let Some(ev) = erx.recv().await {
                let payload = match ev {
                    Event::Online => json!({ "state": "online" }),
                    Event::Offline(msg) => json!({ "state": "offline", "msg": msg }),
                    Event::Aware { doc, update } => {
                        let _ = a.emit("aware", json!({ "doc": doc, "update": B64.encode(update) }));
                        continue;
                    }
                };
                *a.state::<AppState>().net.lock().unwrap() = Some(payload.clone());
                let _ = a.emit("net", payload);
            }
        }));
    }
    if let Some(f) = last_vault_file(app) {
        let _ = std::fs::write(f, path.to_string_lossy().as_bytes());
    }
    remember_vault(app, &path);
    *st.net.lock().unwrap() = None;
    // Swap the handle under a short lock scope, then flush the previous vault
    // before stopping its tasks: a switch must not drop pending disk writes the
    // way an app exit would not.
    let old = st.h.lock().await.replace(Handle { v, cmds, tasks });
    if let Some(old) = old {
        if let Err(err) = old.v.lock().await.flush() {
            eprintln!("could not flush previous vault: {err:#}");
        }
        old.tasks.iter().for_each(|t| t.abort());
    }
    Ok(())
}

async fn with_vault<T>(st: &State<'_, AppState>, f: impl FnOnce(&mut Vault, &UnboundedSender<Cmd>) -> anyhow::Result<T>) -> R<T> {
    let g = st.h.lock().await;
    let h = g.as_ref().ok_or("no vault open")?;
    let mut v = h.v.lock().await;
    f(&mut v, &h.cmds).map_err(e)
}

// the file passed on the command line (double-clicked in a file manager)
fn arg_path(args: &[String], cwd: &Path) -> Option<PathBuf> {
    let a = args.iter().skip(1).find(|a| !a.starts_with('-'))?;
    std::fs::canonicalize(cwd.join(a)).ok().filter(|p| p.is_file())
}

// a file inside a vault opens as a note of that vault, any other file in the local-only editor
async fn open_launch(app: &AppHandle, st: &State<'_, AppState>, p: PathBuf) -> R<serde_json::Value> {
    let Some(root) = p.ancestors().skip(1).find(|d| d.join(".rhodon/meta.json").exists()) else {
        *st.loose.lock().unwrap() = Some(p.clone());
        return Ok(json!({ "loose": p }));
    };
    let rel = p.strip_prefix(root).map_err(e)?.to_string_lossy().replace('\\', "/");
    let cur = with_vault(st, |v, _| Ok(v.dir.clone())).await.ok().and_then(|d| std::fs::canonicalize(d).ok());
    if cur.as_deref() != Some(root) {
        start(app, st, Vault::open(root).map_err(e)?).await?;
    }
    with_vault(st, |v, _| {
        if !v.entries().values().any(|x| *x == rel) {
            v.scan_disk()?;
        }
        Ok(())
    })
    .await?;
    Ok(json!({ "note": rel }))
}

#[tauri::command]
fn read_loose(app: AppHandle, st: State<'_, AppState>) -> R<String> {
    let p = st.loose.lock().unwrap().clone().ok_or("no file open")?;
    #[cfg(mobile)]
    if let Some(uri) = content_uri(&p) {
        let r: serde_json::Value = app.state::<Android>().0.run_mobile_plugin("readUri", json!({ "uri": uri })).map_err(e)?;
        return Ok(r["text"].as_str().unwrap_or_default().to_string());
    }
    let _ = app;
    std::fs::read_to_string(p).map_err(e)
}

#[tauri::command]
fn write_loose(app: AppHandle, st: State<'_, AppState>, text: String) -> R<()> {
    let p = st.loose.lock().unwrap().clone().ok_or("no file open")?;
    #[cfg(mobile)]
    if let Some(uri) = content_uri(&p) {
        return app.state::<Android>().0.run_mobile_plugin::<serde_json::Value>("writeUri", json!({ "uri": uri, "text": text })).map(|_| ()).map_err(e);
    }
    let _ = app;
    std::fs::write(p, text).map_err(e)
}

// files opened from other Android apps arrive as content:// links, read and written through the plugin
#[cfg(mobile)]
fn content_uri(p: &Path) -> Option<&str> {
    p.to_str().filter(|s| s.starts_with("content://"))
}

// a share or open request from another app, taken once ({} when there is none)
#[tauri::command]
fn take_intent(app: AppHandle) -> R<serde_json::Value> {
    #[cfg(mobile)]
    return app.state::<Android>().0.run_mobile_plugin("takeIntent", json!({})).map_err(e);
    #[cfg(desktop)]
    {
        let _ = app;
        Ok(json!({}))
    }
}

// match Android's status and navigation bar icons to the theme (phones only);
// returns the space the bars take, in CSS pixels, since the page is drawn behind them
#[tauri::command]
fn set_bars(app: AppHandle, color: String, dark: bool) -> R<serde_json::Value> {
    #[cfg(mobile)]
    if color.len() == 7 && color.starts_with('#') {
        return app.state::<Android>().0.run_mobile_plugin::<serde_json::Value>("setBars", json!({ "color": color, "dark": dark })).map_err(e);
    }
    let _ = (app, color, dark);
    Ok(serde_json::Value::Null)
}

// route a content:// file from another app like a double-clicked file on desktop: app_state opens it in the loose editor
#[tauri::command]
fn open_uri(st: State<'_, AppState>, uri: String) -> R<()> {
    if !uri.starts_with("content://") {
        return Err("unsupported link".into());
    }
    *st.launch.lock().unwrap() = Some(PathBuf::from(uri));
    Ok(())
}

// App lock: a salted PIN hash (and the fingerprint choice) in the config folder.
// It hides the notes from someone holding the unlocked device; the vault files themselves stay readable on disk.
#[derive(Serialize, serde::Deserialize)]
struct Lock {
    salt: String,
    hash: String,
    biometric: bool,
}

fn lock_path(app: &AppHandle) -> Option<PathBuf> {
    Some(last_vault_file(app)?.with_file_name("lock.json"))
}

fn read_lock(app: &AppHandle) -> Option<Lock> {
    serde_json::from_slice(&std::fs::read(lock_path(app)?).ok()?).ok()
}

fn pin_hash(salt: &str, pin: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!("{salt}:{pin}")))
}

#[tauri::command]
fn lock_state(app: AppHandle) -> serde_json::Value {
    let lock = read_lock(&app);
    json!({ "enabled": lock.is_some(), "biometric": lock.is_some_and(|l| l.biometric), "canBiometric": can_biometric(&app) })
}

// pin None turns the lock off
#[tauri::command]
fn set_lock(app: AppHandle, pin: Option<String>, biometric: bool) -> R<()> {
    let path = lock_path(&app).ok_or("no config folder")?;
    let Some(pin) = pin else {
        return match std::fs::remove_file(&path) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(e(err)),
            _ => Ok(()),
        };
    };
    if pin.chars().count() < 4 {
        return Err("use at least 4 digits".into());
    }
    let salt = hex::encode(rand::random::<[u8; 16]>());
    let lock = Lock { hash: pin_hash(&salt, &pin), salt, biometric };
    std::fs::write(path, serde_json::to_vec(&lock).map_err(e)?).map_err(e)
}

#[tauri::command]
fn set_lock_biometric(app: AppHandle, on: bool) -> R<()> {
    let mut lock = read_lock(&app).ok_or("the app lock is off")?;
    lock.biometric = on;
    std::fs::write(lock_path(&app).ok_or("no config folder")?, serde_json::to_vec(&lock).map_err(e)?).map_err(e)
}

// from the fifth wrong PIN on, each try waits twice as long: 30 s, 60 s, 120 s...
fn pin_wait(fails: u32) -> Option<std::time::Duration> {
    (fails >= 5).then(|| std::time::Duration::from_secs(30 << (fails - 5).min(10)))
}

#[tauri::command]
fn check_pin(app: AppHandle, st: State<'_, AppState>, pin: String) -> R<bool> {
    let mut fails = st.pin_fails.lock().unwrap();
    if let Some(until) = fails.1.filter(|u| *u > std::time::Instant::now()) {
        return Err(format!("Too many tries. Wait {} s.", (until - std::time::Instant::now()).as_secs() + 1));
    }
    if read_lock(&app).is_some_and(|l| pin_hash(&l.salt, &pin) == l.hash) {
        *fails = (0, None);
        return Ok(true);
    }
    fails.0 += 1;
    fails.1 = pin_wait(fails.0).map(|d| std::time::Instant::now() + d);
    Ok(false)
}

fn can_biometric(app: &AppHandle) -> bool {
    #[cfg(mobile)]
    {
        use tauri_plugin_biometric::BiometricExt;
        return app.biometric().status().is_ok_and(|s| s.is_available);
    }
    #[cfg(desktop)]
    {
        let _ = app;
        false
    }
}

#[tauri::command]
async fn unlock_biometric(app: AppHandle) -> R<()> {
    #[cfg(mobile)]
    {
        use tauri_plugin_biometric::BiometricExt;
        if !read_lock(&app).is_some_and(|l| l.biometric) {
            return Err("fingerprint unlock is off".into());
        }
        return app.biometric().authenticate("Unlock Rhodon".into(), Default::default()).map_err(e);
    }
    #[cfg(desktop)]
    {
        let _ = app;
        Err("not available on this device".into())
    }
}

#[derive(Serialize)]
struct Info {
    path: String,
    id: String,
    server: Option<String>,
}

#[tauri::command]
async fn app_state(app: AppHandle, st: State<'_, AppState>) -> R<serde_json::Value> {
    let mut error = None;
    let launch = st.launch.lock().unwrap().take();
    let open = match launch {
        // a vault that fails to open still leaves its file editable on disk
        Some(p) => Some(open_launch(&app, &st, p.clone()).await.unwrap_or_else(|_| {
            *st.loose.lock().unwrap() = Some(p.clone());
            json!({ "loose": p })
        })),
        None => None,
    };
    if open.as_ref().is_some_and(|o| o.get("loose").is_some()) {
        return Ok(json!({ "open": open }));
    }
    if st.h.lock().await.is_none() {
        if let Some(p) = last_vault_file(&app).and_then(|f| std::fs::read_to_string(f).ok()) {
            let path = p.trim().to_string();
            match Vault::open(Path::new(&path)) {
                Ok(v) => {
                    if let Err(err) = start(&app, &st, v).await {
                        error = Some(json!({ "path": path, "message": err }));
                    }
                }
                Err(err) => error = Some(json!({ "path": path, "message": e(err) })),
            }
        }
    }
    let info = with_vault(&st, |v, _| Ok(Info { path: v.dir.to_string_lossy().into(), id: v.meta.vault_id.clone(), server: v.meta.server.clone() })).await.ok();
    Ok(json!({ "vault": info, "error": error, "open": open }))
}

#[tauri::command]
async fn list_vaults(app: AppHandle, st: State<'_, AppState>) -> R<Vec<serde_json::Value>> {
    let cur = with_vault(&st, |v, _| Ok(v.dir.to_string_lossy().to_string())).await.ok();
    Ok(known_vaults(&app)
        .into_iter()
        .map(|p| {
            let missing = !Path::new(&p).join(".rhodon/meta.json").exists();
            json!({ "name": Path::new(&p).file_name().map(|n| n.to_string_lossy().to_string()), "active": cur.as_deref() == Some(p.as_str()), "missing": missing, "path": p })
        })
        .collect())
}

#[tauri::command]
async fn switch_vault(app: AppHandle, st: State<'_, AppState>, path: String) -> R<()> {
    if !known_vaults(&app).contains(&path) {
        return Err("unknown vault".into());
    }
    start(&app, &st, Vault::open(Path::new(&path)).map_err(e)?).await
}

#[tauri::command]
fn net_state(st: State<'_, AppState>) -> Option<serde_json::Value> {
    st.net.lock().unwrap().clone()
}

#[tauri::command]
fn default_dir(app: AppHandle) -> String {
    let saved = app.path().app_config_dir().ok().and_then(|d| std::fs::read_to_string(d.join("main_folder")).ok());
    saved.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).unwrap_or_else(|| if cfg!(mobile) { app.path().app_data_dir() } else { app.path().home_dir() }.map(|h| h.join("Rhodon")).unwrap_or_default().to_string_lossy().into())
}

#[tauri::command]
fn invite_name(invite: String) -> Option<String> {
    rhodon_core::vault::invite_name(&invite)
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> R<()> {
    let lower = url.to_lowercase();
    let target = if lower.starts_with("www.") { format!("https://{url}") } else { url };
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") || lower.starts_with("www.")) {
        return Err("unsupported link".into());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url(target, None::<&str>).map_err(e)
}

fn image_rel_path(path: &str) -> Option<&str> {
    // A leading "./" is a harmless way to write a note-relative path.
    let path = path.trim_start_matches("./");
    if path.is_empty() || path.starts_with('/') || path.contains(['\\', '\0']) || path.contains("//") {
        return None;
    }
    path.split('/').all(|s| !s.is_empty() && !s.starts_with('.')).then_some(path)
}

fn image_mime(path: &str) -> Option<&'static str> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

/// Type of the bytes themselves, never trusting the file extension.
fn image_magic_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && bytes[..4] == *b"RIFF" && bytes[8..12] == *b"WEBP" {
        Some("image/webp")
    } else if bytes.len() >= 12 && bytes[4..8] == *b"ftyp" && (bytes[8..12] == *b"avif" || bytes[8..12] == *b"avis") {
        Some("image/avif")
    } else {
        None
    }
}

#[tauri::command]
async fn read_image(st: State<'_, AppState>, path: String) -> R<String> {
    let rel = image_rel_path(&path).ok_or("unsupported image")?;
    let mime = image_mime(rel).ok_or("unsupported image")?;
    let root = with_vault(&st, |v, _| Ok(v.dir.clone())).await?;
    let root = std::fs::canonicalize(&root).map_err(|_| "image not found".to_string())?;
    let file = std::fs::canonicalize(root.join(rel)).map_err(|_| "image not found".to_string())?;
    let md = std::fs::metadata(&file).map_err(|_| "image not found".to_string())?;
    if !file.starts_with(&root) || !md.is_file() {
        return Err("image not found".into());
    }
    if md.len() > 8 * 1024 * 1024 {
        return Err("image too large".into());
    }
    let bytes = std::fs::read(&file).map_err(|_| "image not found".to_string())?;
    if image_magic_mime(&bytes) != Some(mime) {
        return Err("unsupported image".into());
    }
    Ok(format!("data:{mime};base64,{}", B64.encode(bytes)))
}

// the source checkout this binary was built from
fn repo() -> PathBuf {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    std::fs::canonicalize(&p).unwrap_or(p)
}

fn run_in_repo(cmd: &str, args: &[&str]) -> R<String> {
    let o = std::process::Command::new(cmd).args(args).current_dir(repo()).env("GIT_TERMINAL_PROMPT", "0").output().map_err(e)?;
    if !o.status.success() {
        let err = String::from_utf8_lossy(&o.stderr);
        // the end of a failed build log is the part that says why
        return Err(err.lines().rev().take(12).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"));
    }
    Ok(String::from_utf8_lossy(&o.stdout).to_string())
}

// subjects of commits on origin/main that this build lacks, via the user's own git credentials
#[cfg(desktop)]
fn missing_commits() -> R<Vec<String>> {
    let commit = env!("RHODON_COMMIT");
    if commit.is_empty() {
        return Ok(vec![]);
    }
    run_in_repo("git", &["fetch", "-q", "origin", "main"])?;
    Ok(run_in_repo("git", &["log", "--format=%s", &format!("{commit}..origin/main")])?.lines().map(String::from).collect())
}

// dev builds report updates on the terminal instead (see setup), where agents can see them
#[tauri::command]
async fn update_check() -> R<serde_json::Value> {
    if cfg!(debug_assertions) {
        return Err("Dev build: updates are reported in the terminal".into());
    }
    let news = tauri::async_runtime::spawn_blocking(missing_commits).await.map_err(e)??;
    Ok(json!({ "commit": env!("RHODON_COMMIT"), "news": news }))
}

#[tauri::command]
fn install_command() -> String {
    repo().join("scripts/install.sh").to_string_lossy().into()
}

// shortcut: bare HTTP/1.1 GET that expects Content-Length bodies, which is what our own server sends;
// use a real client if the server moves behind TLS (wss://) or a proxy that chunks responses
#[cfg(mobile)]
fn http_get(path: &str) -> R<Vec<u8>> {
    use std::io::{Read, Write};
    let host = rhodon_core::SERVER.trim_start_matches("ws://").split('/').next().unwrap_or_default();
    let mut s = std::net::TcpStream::connect(host).map_err(e)?;
    s.set_read_timeout(Some(std::time::Duration::from_secs(120))).map_err(e)?;
    write!(s, "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").map_err(e)?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(e)?;
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or("bad response from update server")?;
    let status = String::from_utf8_lossy(&buf[..end]).lines().next().unwrap_or_default().to_string();
    if !status.starts_with("HTTP/1.1 200") {
        return Err(format!("update server: {status}"));
    }
    Ok(buf.split_off(end + 4))
}

// phones compare with the release that scripts/release-android.sh published on the sync server
#[cfg(mobile)]
fn missing_commits() -> R<Vec<String>> {
    let commit = env!("RHODON_COMMIT");
    let latest: serde_json::Value = serde_json::from_slice(&http_get("/app/latest.json")?).map_err(e)?;
    if commit.is_empty() || latest["commit"] == commit {
        return Ok(vec![]);
    }
    let log = latest["log"].as_array().cloned().unwrap_or_default();
    Ok(log.iter().take_while(|c| c[0] != commit).filter_map(|c| c[1].as_str().map(String::from)).collect())
}

#[cfg(mobile)]
struct Android(tauri::plugin::PluginHandle<tauri::Wry>);

// download the published APK and hand it to Android's installer
#[cfg(mobile)]
#[tauri::command]
async fn update_now(app: AppHandle) -> R<()> {
    let apk = app.path().app_cache_dir().map_err(e)?.join("update.apk");
    let bytes = tauri::async_runtime::spawn_blocking(|| http_get("/app/rhodon.apk")).await.map_err(e)??;
    std::fs::create_dir_all(apk.parent().unwrap()).map_err(e)?;
    std::fs::write(&apk, bytes).map_err(e)?;
    app.state::<Android>().0.run_mobile_plugin::<serde_json::Value>("install", json!({ "path": apk })).map_err(e)?;
    Ok(())
}

// pull, rebuild and reinstall, then restart into the new binary
#[cfg(desktop)]
#[tauri::command]
async fn update_now(app: AppHandle) -> R<()> {
    tauri::async_runtime::spawn_blocking(|| {
        run_in_repo("git", &["pull", "--ff-only", "-q", "origin", "main"])?;
        run_in_repo("sh", &["scripts/install.sh"])
    })
    .await
    .map_err(e)??;
    // install replaced the file we run from, so /proc reports it as "(deleted)"
    let exe = std::env::current_exe().map_err(e)?.to_string_lossy().trim_end_matches(" (deleted)").to_string();
    // wait for this instance to exit, or the single-instance check hands the launch back to it
    std::process::Command::new("sh").args(["-c", "sleep 1; exec \"$0\"", &exe]).spawn().map_err(e)?;
    app.exit(0);
    Ok(())
}

#[derive(Serialize)]
struct NoteOutline {
    path: String,
    headings: Vec<String>,
}

fn headings(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fence: Option<char> = None;
    for line in text.lines() {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            let ch = t.chars().next().unwrap();
            match fence {
                None => fence = Some(ch),
                Some(f) if f == ch => fence = None,
                _ => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let hashes = t.chars().take_while(|c| *c == '#').count();
        if hashes == 0 || hashes > 6 {
            continue;
        }
        let rest = t[hashes..].trim_start();
        if rest.is_empty() {
            continue;
        }
        let heading = rest.trim_end_matches('#').trim();
        if !heading.is_empty() {
            out.push(heading.to_string());
        }
    }
    out
}

#[tauri::command]
async fn note_index(st: State<'_, AppState>) -> R<Vec<NoteOutline>> {
    with_vault(&st, |v, _| {
        let mut out = Vec::new();
        for (id, path) in v.entries() {
            out.push(NoteOutline { path, headings: headings(&v.text(&id)) });
        }
        Ok(out)
    })
    .await
}

fn vault_dir(app: &AppHandle, main: &str, name: &str) -> R<PathBuf> {
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err("invalid vault name".into());
    }
    if let Ok(d) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&d);
        let _ = std::fs::write(d.join("main_folder"), main.trim());
    }
    let dir = Path::new(main.trim()).join(name);
    std::fs::create_dir_all(&dir).map_err(e)?;
    Ok(dir)
}

#[tauri::command]
async fn create_vault(app: AppHandle, st: State<'_, AppState>, main: String, name: String) -> R<()> {
    let dir = vault_dir(&app, &main, &name)?;
    let mut v = Vault::create(&dir, Some(rhodon_core::SERVER.into()), Some(rhodon_core::SECRET.into())).map_err(e)?;
    v.scan_disk().map_err(e)?;
    start(&app, &st, v).await
}

#[tauri::command]
async fn join_vault(app: AppHandle, st: State<'_, AppState>, main: String, name: String, invite: String) -> R<()> {
    let dir = vault_dir(&app, &main, &name)?;
    let v = Vault::join(&dir, &invite).map_err(e)?;
    start(&app, &st, v).await
}

#[tauri::command]
async fn list_files(st: State<'_, AppState>) -> R<Vec<serde_json::Value>> {
    with_vault(&st, |v, _| Ok(v.entries().into_iter().map(|(id, path)| json!({ "id": id, "path": path })).collect())).await
}

#[tauri::command]
async fn open_doc(st: State<'_, AppState>, id: String) -> R<String> {
    with_vault(&st, |v, _| {
        if !rhodon_core::vault::valid_id(&id) {
            anyhow::bail!("bad id");
        }
        Ok(B64.encode(v.full_state_of(&id)))
    })
    .await
}

#[tauri::command]
async fn doc_update(st: State<'_, AppState>, id: String, update: String) -> R<()> {
    let bytes = B64.decode(update).map_err(e)?;
    with_vault(&st, |v, c| {
        v.apply_ui(&id, &bytes)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn aware_update(st: State<'_, AppState>, doc: String, update: String) -> R<()> {
    let bytes = B64.decode(update).map_err(e)?;
    with_vault(&st, |_, c| {
        let _ = c.send(Cmd::Aware { doc, update: bytes });
        Ok(())
    })
    .await
}

/// Store a pasted or picked image under attachments/ so it syncs with the vault. Returns its vault path.
#[tauri::command]
async fn save_attachment(st: State<'_, AppState>, name: String, data: String) -> R<String> {
    let bytes = B64.decode(data).map_err(e)?;
    let ext = match image_magic_mime(&bytes).ok_or("not a supported image")? {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "avif",
    };
    // markdown links break on spaces and brackets, so keep names to plain characters
    let stem: String = Path::new(&name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
        .chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).take(60).collect();
    let stem = if stem.trim_matches('-').is_empty() { "image".into() } else { stem };
    with_vault(&st, |v, c| {
        let path = v.add_attachment(&format!("attachments/{stem}.{ext}"), &bytes)?;
        let _ = c.send(Cmd::Poke);
        Ok(path)
    })
    .await
}

#[tauri::command]
async fn create_file(st: State<'_, AppState>, path: String) -> R<String> {
    with_vault(&st, |v, c| {
        let id = v.create_file(&path)?;
        let _ = c.send(Cmd::Poke);
        Ok(id)
    })
    .await
}

#[tauri::command]
async fn rename_file(st: State<'_, AppState>, id: String, path: String) -> R<()> {
    with_vault(&st, |v, c| {
        v.rename_file(&id, &path)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn delete_file(st: State<'_, AppState>, id: String) -> R<()> {
    with_vault(&st, |v, c| {
        v.delete_file(&id)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn create_dir(st: State<'_, AppState>, path: String) -> R<()> {
    with_vault(&st, |v, c| {
        v.create_dir(&path)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn rename_dir(st: State<'_, AppState>, from: String, to: String) -> R<()> {
    with_vault(&st, |v, c| {
        v.rename_dir(&from, &to)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn delete_dir(st: State<'_, AppState>, path: String) -> R<()> {
    with_vault(&st, |v, c| {
        v.delete_dir(&path)?;
        let _ = c.send(Cmd::Poke);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn list_dirs(st: State<'_, AppState>) -> R<Vec<String>> {
    with_vault(&st, |v, _| Ok(v.dirs().into_iter().collect())).await
}

#[tauri::command]
async fn list_trash(st: State<'_, AppState>) -> R<Vec<rhodon_core::vault::Trashed>> {
    with_vault(&st, |v, _| Ok(v.list_trash())).await
}

#[tauri::command]
async fn restore_trash(st: State<'_, AppState>, key: String) -> R<String> {
    with_vault(&st, |v, c| {
        let id = v.restore_trash(&key)?;
        let _ = c.send(Cmd::Poke);
        Ok(id)
    })
    .await
}

#[tauri::command]
async fn purge_trash(st: State<'_, AppState>, key: String) -> R<()> {
    with_vault(&st, |v, _| v.purge_trash(&key)).await
}

#[tauri::command]
async fn empty_trash(st: State<'_, AppState>) -> R<usize> {
    with_vault(&st, |v, _| v.empty_trash()).await
}

#[tauri::command]
async fn export_vault(st: State<'_, AppState>, path: String) -> R<rhodon_core::vault::ExportReport> {
    with_vault(&st, |v, _| v.export_markdown(Path::new(&path))).await
}

#[tauri::command]
async fn import_folder(st: State<'_, AppState>, path: String) -> R<rhodon_core::vault::ImportReport> {
    with_vault(&st, |v, c| {
        let report = v.import_markdown(Path::new(&path))?;
        let _ = c.send(Cmd::Poke);
        Ok(report)
    })
    .await
}

#[tauri::command]
async fn search(st: State<'_, AppState>, q: String) -> R<Vec<serde_json::Value>> {
    with_vault(&st, |v, _| Ok(v.search(&q).into_iter().map(|(id, path, lines, count)| json!({ "id": id, "path": path, "lines": lines.into_iter().map(|(n, t)| json!({ "n": n, "t": t })).collect::<Vec<_>>(), "count": count })).collect())).await
}

#[tauri::command]
async fn backlinks(st: State<'_, AppState>, path: String) -> R<Vec<serde_json::Value>> {
    with_vault(&st, |v, _| Ok(v.backlinks(&path).into_iter().map(|(id, path, lines)| json!({ "id": id, "path": path, "lines": lines.into_iter().map(|(n, t)| json!({ "n": n, "t": t })).collect::<Vec<_>>() })).collect())).await
}

#[tauri::command]
async fn invite(st: State<'_, AppState>) -> R<String> {
    with_vault(&st, |v, _| v.invite()).await
}

#[cfg(debug_assertions)]
#[tauri::command]
fn debug_log(app: AppHandle, msg: String) {
    if let Ok(d) = app.path().app_config_dir() {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(d.join("debug.log")) {
            let _ = writeln!(f, "{msg}");
        }
    }
}

// debug builds only: run JS dropped into <config>/eval.js inside the webview, for scripted UI tests
#[cfg(debug_assertions)]
fn eval_hook(app: &tauri::App) {
    let h = app.handle().clone();
    let Ok(f) = app.path().app_config_dir().map(|d| d.join("eval.js")) else { return };
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if let Ok(js) = std::fs::read_to_string(&f) {
                let _ = std::fs::remove_file(&f);
                if let Some(w) = h.get_webview_window("main") {
                    let _ = w.eval(&js);
                }
            }
        }
    });
}

#[cfg(not(debug_assertions))]
#[tauri::command]
fn debug_log(_msg: String) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK's DMA-BUF renderer stops painting after scrolling Settings on Hyprland (Intel + NVIDIA);
    // still overridable from the environment
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    let b = tauri::Builder::default();
    // release only, so a dev build can run next to the installed app
    #[cfg(all(desktop, not(debug_assertions)))]
    let b = b.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        if let Some(p) = arg_path(&args, Path::new(&cwd)) {
            *app.state::<AppState>().launch.lock().unwrap() = Some(p);
            let _ = app.emit("launch", ());
        }
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }));
    #[cfg(mobile)]
    let b = b.plugin(tauri_plugin_biometric::init());
    // Android glue in RhodonPlugin.kt: updates, shares and opened files
    #[cfg(mobile)]
    let b = b.plugin(
        tauri::plugin::Builder::<tauri::Wry, ()>::new("rhodon")
            .setup(|app, api| {
                app.manage(Android(api.register_android_plugin("app.rhodon.notes", "RhodonPlugin")?));
                Ok(())
            })
            .build(),
    );
    b.setup(|app| {
        let cwd = std::env::current_dir().unwrap_or_default();
        *app.state::<AppState>().launch.lock().unwrap() = arg_path(&std::env::args().collect::<Vec<_>>(), &cwd);
        #[cfg(debug_assertions)]
        eval_hook(app);
        #[cfg(all(desktop, debug_assertions))]
        std::thread::spawn(|| match missing_commits() {
            Ok(news) if !news.is_empty() => eprintln!("rhodon: origin/main has {} commit(s) this build lacks:\n  {}", news.len(), news.join("\n  ")),
            _ => {}
        });
        Ok(())
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .manage(AppState::default())
    .invoke_handler(tauri::generate_handler![
        app_state, net_state, default_dir, invite_name, open_url, note_index, list_vaults, switch_vault, create_vault, join_vault, list_files, open_doc, save_attachment, doc_update, aware_update, create_file, rename_file, delete_file, create_dir, rename_dir, delete_dir, list_dirs, list_trash, restore_trash, purge_trash, empty_trash, export_vault, import_folder, search, backlinks, invite, read_image, read_loose, write_loose, take_intent, open_uri, set_bars, lock_state, set_lock, set_lock_biometric, check_pin, unlock_biometric, update_check, install_command, update_now, debug_log
    ])
    .build(tauri::generate_context!())
    .expect("error building app")
    .run(|app, ev| {
        if let tauri::RunEvent::Exit = ev {
            let st = app.state::<AppState>();
            tauri::async_runtime::block_on(async {
                if let Some(h) = st.h.lock().await.as_ref() {
                    let _ = h.v.lock().await.flush();
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pin_hash_depends_on_salt_and_pin() {
        assert_eq!(pin_hash("s", "1234"), pin_hash("s", "1234"));
        assert_ne!(pin_hash("s", "1234"), pin_hash("t", "1234"));
        assert_ne!(pin_hash("s", "1234"), pin_hash("s", "1235"));
    }

    #[test]
    fn wrong_pins_slow_down_from_the_fifth() {
        assert_eq!(pin_wait(4), None);
        assert_eq!(pin_wait(5), Some(std::time::Duration::from_secs(30)));
        assert_eq!(pin_wait(7), Some(std::time::Duration::from_secs(120)));
        assert!(pin_wait(100).is_some(), "no overflow");
    }

    #[test]
    fn rel_paths() {
        for bad in ["../x.png", "/abs.png", "a/../b.png", "a\\b.png", "", ".hidden.png", "a//b.png", "a/./b.png", "a/\0b.png"] {
            assert_eq!(image_rel_path(bad), None, "{bad:?}");
        }
        assert_eq!(image_rel_path("img/pic.png"), Some("img/pic.png"));
        assert_eq!(image_rel_path("a/b/c.jpg"), Some("a/b/c.jpg"));
        assert_eq!(image_rel_path("./a.png"), Some("a.png"));
        assert_eq!(image_rel_path("././a/b.png"), Some("a/b.png"));
        assert_eq!(image_rel_path("./../x.png"), None);
    }

    #[test]
    fn mimes() {
        for (p, m) in [("a.png", "image/png"), ("a.jpg", "image/jpeg"), ("a.jpeg", "image/jpeg"), ("a.gif", "image/gif"), ("a.webp", "image/webp"), ("a.avif", "image/avif"), ("A.PNG", "image/png")] {
            assert_eq!(image_mime(p), Some(m), "{p}");
        }
        for bad in ["a.svg", "a.exe", "a", "a.png.exe", ".png"] {
            assert_eq!(image_mime(bad), None, "{bad}");
        }
    }

    // What read_image enforces: the sniffed type must be the one the extension claims.
    fn ext_matches(path: &str, bytes: &[u8]) -> bool {
        image_mime(path).is_some() && image_mime(path) == image_magic_mime(bytes)
    }

    #[test]
    fn magic_bytes_accept_each_type() {
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let jpeg = b"\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01";
        let gif87 = b"GIF87a\x01\x00\x01\x00";
        let gif89 = b"GIF89a\x01\x00\x01\x00";
        let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00";
        let avif = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1";
        let avis = b"\x00\x00\x00\x1cftypavis\x00\x00\x00\x00avismif1";
        for (path, bytes, mime) in [
            ("a.png", png.as_slice(), "image/png"),
            ("a.jpg", jpeg.as_slice(), "image/jpeg"),
            ("a.jpeg", jpeg.as_slice(), "image/jpeg"),
            ("a.gif", gif87.as_slice(), "image/gif"),
            ("a.gif", gif89.as_slice(), "image/gif"),
            ("a.webp", webp.as_slice(), "image/webp"),
            ("a.avif", avif.as_slice(), "image/avif"),
            ("a.avif", avis.as_slice(), "image/avif"),
        ] {
            assert_eq!(image_magic_mime(bytes), Some(mime), "{path}");
            assert!(ext_matches(path, bytes), "{path}");
        }
    }

    #[test]
    fn magic_bytes_reject_mismatched_extension() {
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let jpeg = b"\xFF\xD8\xFF\xE0\x00\x10JFIF\x00\x01";
        let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00";
        let avif = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1";
        assert!(!ext_matches("a.jpg", png));
        assert!(!ext_matches("a.png", jpeg));
        assert!(!ext_matches("a.gif", webp));
        assert!(!ext_matches("a.webp", avif));
        assert!(!ext_matches("a.avif", webp));
        assert!(!ext_matches("a.png", b""));
    }

    #[test]
    fn magic_bytes_reject_truncated_or_garbage() {
        for bad in [
            b"".as_slice(),
            b"\x89PNG",
            b"GIF8",
            b"RIFF\x24\x00\x00\x00WEB",
            b"\x00\x00\x00\x1cftypavi",
            b"\x00\x00\x00\x1cftypmif1\x00\x00\x00\x00avifmif1",
            b"not an image",
            b"<svg xmlns='http://www.w3.org/2000/svg'></svg>",
        ] {
            assert_eq!(image_magic_mime(bad), None, "{bad:?}");
        }
    }
}
