// The desktop app: a Tauri window around the web UI. Everything vault related lives in
// rhodon-session (shared with the phone app); this file adds what only the desktop does:
// files opened from the file manager, the loose-file editor, links, and self-updates.
use rhodon_session::{e, Session, R};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
struct AppState {
    launch: std::sync::Mutex<Option<PathBuf>>,
    loose: std::sync::Mutex<Option<PathBuf>>,
}

// every vault command from the UI, by name (see Session::call)
#[tauri::command]
async fn call(s: State<'_, Session>, cmd: String, args: Value) -> R<Value> {
    s.call(&cmd, args).await
}

// the file passed on the command line (double-clicked in a file manager)
fn arg_path(args: &[String], cwd: &Path) -> Option<PathBuf> {
    let a = args.iter().skip(1).find(|a| !a.starts_with('-'))?;
    std::fs::canonicalize(cwd.join(a)).ok().filter(|p| p.is_file())
}

// a file inside a vault opens as a note of that vault, any other file in the local-only editor
async fn open_launch(s: &Session, st: &AppState, p: PathBuf) -> R<Value> {
    let Some(root) = p.ancestors().skip(1).find(|d| d.join(".rhodon/meta.json").exists()) else {
        *st.loose.lock().unwrap() = Some(p.clone());
        return Ok(json!({ "loose": p }));
    };
    let rel = p.strip_prefix(root).map_err(e)?.to_string_lossy().replace('\\', "/");
    let cur = s.with_vault(|v, _| Ok(v.dir.clone())).await.ok().and_then(|d| std::fs::canonicalize(d).ok());
    if cur.as_deref() != Some(root) {
        s.start(rhodon_core::Vault::open(root).map_err(e)?).await?;
    }
    s.with_vault(|v, _| {
        if !v.entries().values().any(|x| *x == rel) {
            v.scan_disk()?;
        }
        Ok(())
    })
    .await?;
    Ok(json!({ "note": rel }))
}

#[tauri::command]
async fn app_state(s: State<'_, Session>, st: State<'_, AppState>) -> R<Value> {
    let launch = st.launch.lock().unwrap().take();
    let open = match launch {
        // a vault that fails to open still leaves its file editable on disk
        Some(p) => Some(open_launch(&s, &st, p.clone()).await.unwrap_or_else(|_| {
            *st.loose.lock().unwrap() = Some(p.clone());
            json!({ "loose": p })
        })),
        None => None,
    };
    if open.as_ref().is_some_and(|o| o.get("loose").is_some()) {
        return Ok(json!({ "open": open }));
    }
    let mut state = s.call("app_state", Value::Null).await?;
    state["open"] = open.unwrap_or(Value::Null);
    Ok(state)
}

#[tauri::command]
fn read_loose(st: State<'_, AppState>) -> R<String> {
    let p = st.loose.lock().unwrap().clone().ok_or("no file open")?;
    std::fs::read_to_string(p).map_err(e)
}

#[tauri::command]
fn write_loose(st: State<'_, AppState>, text: String) -> R<()> {
    let p = st.loose.lock().unwrap().clone().ok_or("no file open")?;
    std::fs::write(p, text).map_err(e)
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

// a calendar reminder as a desktop notification
/// The clipboard's text, for Paste in the app's own right-click menu (WebKit will not hand it to the page).
/// A sync command, so it runs on the GTK main thread.
#[tauri::command]
fn clipboard_text() -> Option<String> {
    #[cfg(target_os = "linux")]
    return gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).wait_for_text().map(|s| s.to_string());
    #[cfg(not(target_os = "linux"))]
    None
}

// shortcut: shells out to notify-send (libnotify) instead of pulling a D-Bus client into the build; switch to tauri-plugin-notification if a desktop lacks it
#[tauri::command]
fn notify(title: String, body: String) -> R<()> {
    std::process::Command::new("notify-send").args(["-a", "Rhodon", "-i", "rhodon", "--", &title, &body]).spawn().map(|_| ()).map_err(e)
}

// ---------- self-update from GitHub releases ----------
// A few times a day the app asks for the latest release; when it is newer, a download button
// appears in the title bar. Its popup shows the release notes; Update downloads with a progress
// bar and swaps the binary next to the running one; then the user confirms the restart.
// shortcut: shells out to `curl` and `tar` instead of pulling an HTTP client into the build.

const REPO: &str = "Sylviromi/rhodon";
const ASSET: &str = "rhodon-x86_64-linux.tar.gz";

/// Directory of an installed (not `cargo build`) binary we may replace.
fn install_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    if exe.components().any(|c| c.as_os_str() == "target") {
        return None; // source build: updates come from the checkout
    }
    let dir = exe.parent()?.to_path_buf();
    let probe = dir.join(".rhodon-write-test");
    std::fs::write(&probe, b"").ok()?;
    let _ = std::fs::remove_file(probe);
    Some(dir)
}

/// The latest release: tag, notes, and our tarball's URL and size. RHODON_UPDATE_URL overrides
/// the release-info URL, to test the whole flow against a local `file://` JSON.
fn latest() -> R<Value> {
    let api = std::env::var("RHODON_UPDATE_URL").unwrap_or_else(|_| format!("https://api.github.com/repos/{REPO}/releases/latest"));
    let out = std::process::Command::new("curl").args(["-fsSL", "--max-time", "20"]).arg(api).output().map_err(e)?;
    let json: Value = serde_json::from_slice(&out.stdout).map_err(|_| "Could not reach GitHub".to_string())?;
    parse_release(&json).ok_or_else(|| "The latest release has no Linux build".into())
}

fn parse_release(json: &Value) -> Option<Value> {
    let asset = json["assets"].as_array()?.iter().find(|a| a["name"] == ASSET)?;
    Some(json!({
        "tag": json["tag_name"].as_str()?,
        "notes": json["body"].as_str().unwrap_or("").trim(),
        "url": asset["browser_download_url"].as_str()?,
        "size": asset["size"].as_u64().unwrap_or(0),
    }))
}

fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut parts = v.trim_start_matches('v').split('.');
    let mut next = || parts.next()?.split('-').next()?.parse().ok();
    Some((next()?, next()?, next()?))
}

fn newer(tag: &str, current: &str) -> bool {
    matches!((parse_version(tag), parse_version(current)), (Some(a), Some(b)) if a > b)
}

/// This build's version, and the newer release on offer (null when up to date).
#[tauri::command]
async fn update_check() -> R<Value> {
    const VERSION: &str = env!("CARGO_PKG_VERSION");
    if install_dir().is_none() {
        return Err(format!("Rhodon {VERSION}: source builds update by rebuilding"));
    }
    let release = tauri::async_runtime::spawn_blocking(latest).await.map_err(e)??;
    let offer = if newer(release["tag"].as_str().unwrap_or(""), VERSION) { release } else { Value::Null };
    Ok(json!({ "current": VERSION, "release": offer }))
}

/// Download `release` and swap the binary in; "update-progress" events carry the bytes so far.
/// The running app keeps its old binary until the user restarts.
#[tauri::command]
async fn update_now(app: AppHandle, release: Value) -> R<()> {
    let dir = install_dir().ok_or("source builds update by rebuilding")?;
    let exe = std::env::current_exe().map_err(e)?.to_string_lossy().trim_end_matches(" (deleted)").to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let tmp = dir.join(".rhodon-update");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).map_err(e)?;
        let result = (|| -> R<()> {
            let archive = tmp.join(ASSET);
            let url = release["url"].as_str().ok_or("no download in the release")?;
            let mut curl = std::process::Command::new("curl").args(["-fsSL", "--max-time", "600", "-o"]).arg(&archive).arg(url).spawn().map_err(|x| format!("curl: {x}"))?;
            let status = loop {
                if let Some(status) = curl.try_wait().map_err(e)? {
                    break status;
                }
                let _ = app.emit("update-progress", std::fs::metadata(&archive).map_or(0, |m| m.len()));
                std::thread::sleep(std::time::Duration::from_millis(100));
            };
            if !status.success() {
                return Err("download failed".into());
            }
            let unpacked = std::process::Command::new("tar").args(["--no-same-owner", "-xzf"]).arg(&archive).arg("-C").arg(&tmp).status();
            if !unpacked.is_ok_and(|s| s.success()) {
                return Err("could not unpack the release".into());
            }
            let new = tmp.join("rhodon").join("rhodon");
            if !new.is_file() {
                return Err("rhodon missing from the release".into());
            }
            std::fs::rename(&new, &exe).map_err(e)
        })();
        let _ = std::fs::remove_dir_all(&tmp);
        result
    })
    .await
    .map_err(e)?
}

/// Restart into the binary update_now installed.
#[tauri::command]
fn update_restart(app: AppHandle) -> R<()> {
    // the update replaced the file we run from, so /proc reports it as "(deleted)"
    let exe = std::env::current_exe().map_err(e)?.to_string_lossy().trim_end_matches(" (deleted)").to_string();
    // wait for this instance to exit, or the single-instance check hands the launch back to it
    std::process::Command::new("sh").args(["-c", "sleep 1; exec \"$0\"", &exe]).spawn().map_err(e)?;
    app.exit(0);
    Ok(())
}

/// The desktop's own colours for the "System" theme, as a theme entry (bg, fg, selection, cursor,
/// red, green, yellow, blue, magenta, cyan, bright blue). Read from the GTK 4 user stylesheet,
/// where Caelestia, matugen and similar tools write the libadwaita colour names; None without one.
#[tauri::command]
fn system_colors(app: AppHandle) -> Option<Vec<String>> {
    let css = std::fs::read_to_string(app.path().config_dir().ok()?.join("gtk-4.0/gtk.css")).ok()?;
    gtk_colors(&css)
}

fn gtk_colors(css: &str) -> Option<Vec<String>> {
    let defs: std::collections::HashMap<&str, &str> = css
        .lines()
        .filter_map(|l| l.trim().strip_prefix("@define-color "))
        .filter_map(|l| l.trim_end_matches(';').split_once(' '))
        .map(|(k, v)| (k, v.trim()))
        .collect();
    // follow @references a few steps; only plain #rrggbb values count
    let get = |name: &str| {
        let mut v = *defs.get(name)?;
        for _ in 0..4 {
            match v.strip_prefix('@') {
                Some(r) => v = defs.get(r)?,
                None => break,
            }
        }
        (v.len() == 7 && v.starts_with('#') && v[1..].chars().all(|c| c.is_ascii_hexdigit())).then(|| v.to_lowercase())
    };
    let (bg, fg, accent) = (get("window_bg_color")?, get("window_fg_color")?, get("accent_color").or_else(|| get("accent_bg_color"))?);
    let or = |names: &[&str], fallback: &str| names.iter().find_map(|n| get(n)).unwrap_or_else(|| fallback.to_string());
    Some(vec![
        bg,
        fg.clone(),
        or(&["accent_bg_color"], &accent),
        fg,
        or(&["error_color", "destructive_color", "red_3"], "#e66868"),
        or(&["success_color", "green_3"], "#6fd49a"),
        or(&["warning_color", "yellow_3"], "#e0b86d"),
        accent.clone(),
        or(&["purple_3"], "#c49de0"),
        or(&["teal_3", "blue_2"], "#7fd4cf"),
        accent,
    ])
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

/// WebKitGTK's DMA-BUF renderer on the NVIDIA driver stopped painting after scrolling Settings on
/// Hyprland (Intel + NVIDIA laptop). Turning it off copies every frame through the CPU: a 60-card
/// whiteboard panned at 4 fps. Rendering on the Intel GPU through Mesa froze the window at launch
/// (WebKit 2.54), so frames stay on the NVIDIA GPU and reach the window through shared memory,
/// which pans smoothly. Any of these env vars set by hand wins.
#[cfg(target_os = "linux")]
fn pick_gpu() {
    let set = |k: &str| std::env::var_os(k).is_some();
    if !Path::new("/proc/driver/nvidia").exists()
        || ["WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_DMABUF_RENDERER_FORCE_SHM", "__EGL_VENDOR_LIBRARY_FILENAMES"].into_iter().any(set)
    {
        return;
    }
    // left alone, glvnd hands a display driven by the Intel GPU to Mesa, which is the path that froze
    const NVIDIA: &str = "/usr/share/glvnd/egl_vendor.d/10_nvidia.json";
    if Path::new(NVIDIA).exists() {
        std::env::set_var("__EGL_VENDOR_LIBRARY_FILENAMES", NVIDIA);
    }
    std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
}

pub fn run() {
    #[cfg(target_os = "linux")]
    pick_gpu();
    let b = tauri::Builder::default();
    // release only, so a dev build can run next to the installed app
    #[cfg(not(debug_assertions))]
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
    b.setup(|app| {
        let cwd = std::env::current_dir().unwrap_or_default();
        *app.state::<AppState>().launch.lock().unwrap() = arg_path(&std::env::args().collect::<Vec<_>>(), &cwd);
        let handle = app.handle().clone();
        let config = app.path().app_config_dir()?;
        let main = app.path().home_dir()?.join("Rhodon");
        app.manage(Session::new(config, main, Arc::new(move |name, payload| {
            let _ = handle.emit(name, payload);
        })));
        #[cfg(debug_assertions)]
        eval_hook(app);
        Ok(())
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .manage(AppState::default())
    .invoke_handler(tauri::generate_handler![call, app_state, system_colors, open_url, read_loose, write_loose, update_check, update_now, update_restart, debug_log, notify, clipboard_text])
    .build(tauri::generate_context!())
    .expect("error building app")
    .run(|app, ev| {
        if let tauri::RunEvent::Exit = ev {
            tauri::async_runtime::block_on(app.state::<Session>().flush());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{gtk_colors, newer, parse_release, ASSET};

    #[test]
    fn compares_versions() {
        assert!(newer("v0.4.0", "0.3.9"));
        assert!(newer("v1.0.0", "0.10.0"));
        assert!(!newer("v0.3.0", "0.3.0"));
        assert!(!newer("v0.3.0-rc1", "0.3.0"));
        assert!(!newer("nightly", "0.3.0"));
    }

    #[test]
    fn reads_release_json() {
        let json = serde_json::json!({
            "tag_name": "v0.4.0",
            "body": "- Live preview\n",
            "assets": [
                {"name": "other.tar.gz", "browser_download_url": "x", "size": 1},
                {"name": ASSET, "browser_download_url": "https://e/t.tgz", "size": 12345}
            ]
        });
        let r = parse_release(&json).unwrap();
        assert_eq!((r["tag"].as_str(), r["url"].as_str(), r["size"].as_u64()), (Some("v0.4.0"), Some("https://e/t.tgz"), Some(12345)));
        assert!(r["notes"].as_str().unwrap().contains("Live preview"));
        assert!(parse_release(&serde_json::json!({"tag_name": "v1", "assets": []})).is_none());
    }

    #[test]
    fn reads_libadwaita_colours_following_references() {
        let css = "@define-color accent_color #B7C4FF;\n@define-color window_bg_color @base;\n@define-color base #131317;\n@define-color window_fg_color #e4e1e7;\n@define-color error_color alpha(@red, 0.5);";
        let c = gtk_colors(css).unwrap();
        assert_eq!(c.len(), 11);
        assert_eq!((c[0].as_str(), c[1].as_str(), c[7].as_str()), ("#131317", "#e4e1e7", "#b7c4ff"));
        assert_eq!(c[4], "#e66868", "a computed colour falls back");
        assert!(gtk_colors("@define-color accent_color #fff000;").is_none(), "no window colours, no theme");
    }
}
