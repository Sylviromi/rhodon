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
async fn update_check() -> R<Value> {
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

// pull, rebuild and reinstall, then restart into the new binary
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

pub fn run() {
    // WebKitGTK's DMA-BUF renderer stops painting after scrolling Settings on Hyprland (Intel + NVIDIA);
    // still overridable from the environment
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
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
        #[cfg(debug_assertions)]
        std::thread::spawn(|| match missing_commits() {
            Ok(news) if !news.is_empty() => eprintln!("rhodon: origin/main has {} commit(s) this build lacks:\n  {}", news.len(), news.join("\n  ")),
            _ => {}
        });
        Ok(())
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .manage(AppState::default())
    .invoke_handler(tauri::generate_handler![call, app_state, system_colors, open_url, read_loose, write_loose, update_check, install_command, update_now, debug_log])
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
    use super::gtk_colors;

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
