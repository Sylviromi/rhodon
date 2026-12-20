//! The open vault and the commands the UI calls on it, the same on every platform.
//! The desktop app (Tauri) and the phone app (Kotlin, through UniFFI) both route
//! `call(cmd, args)` here and pass on the events it emits.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rhodon_core::{local, run as run_sync, Cmd, Event, Shared, Vault};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

pub type R<T> = Result<T, String>;
pub fn e<E: std::fmt::Display>(x: E) -> String {
    format!("{x:#}")
}

/// Receives (event name, payload): "doc-update", "attachment", "aware", "net".
pub type Sink = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Handle {
    v: Shared,
    cmds: UnboundedSender<Cmd>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

/// host:port of the sync server, which also serves the phone app's updates over plain HTTP.
pub fn server_host() -> String {
    rhodon_core::default_server().map(|(s, _)| s.trim_start_matches("ws://").split('/').next().unwrap_or_default().to_string()).unwrap_or_default()
}

pub struct Session {
    /// Where the app keeps its own small files: last vault, known vaults, lock.
    config: PathBuf,
    /// The folder new vaults go into unless the user picked another.
    default_main: PathBuf,
    sink: Sink,
    h: tokio::sync::Mutex<Option<Handle>>,
    net: Arc<std::sync::Mutex<Option<Value>>>,
    // wrong PINs so far and when the next try is allowed
    pin_fails: std::sync::Mutex<(u32, Option<std::time::Instant>)>,
}

fn arg<T: for<'de> Deserialize<'de>>(a: &Value, k: &str) -> R<T> {
    serde_json::from_value(a.get(k).cloned().unwrap_or(Value::Null)).map_err(|err| format!("{k}: {err}"))
}

fn to<T: Serialize>(x: T) -> R<Value> {
    serde_json::to_value(x).map_err(e)
}

impl Session {
    pub fn new(config: PathBuf, default_main: PathBuf, sink: Sink) -> Self {
        let _ = std::fs::create_dir_all(&config);
        Self { config, default_main, sink, h: Default::default(), net: Default::default(), pin_fails: Default::default() }
    }

    fn known_vaults(&self) -> Vec<String> {
        let s = std::fs::read_to_string(self.config.join("vaults")).unwrap_or_default();
        s.lines().filter(|l| !l.is_empty()).map(String::from).collect()
    }

    fn remember_vault(&self, path: &Path) {
        let mut all = self.known_vaults();
        let p = path.to_string_lossy().to_string();
        if !all.contains(&p) {
            all.push(p);
            let _ = std::fs::write(self.config.join("vaults"), all.join("\n"));
        }
    }

    pub async fn start(&self, mut vault: Vault) -> R<()> {
        let mut changes = vault.take_changes().ok_or("vault already started")?;
        if let Some((server, secret)) = rhodon_core::default_server() {
            vault.set_server(Some(server), Some(secret)).map_err(e)?;
        }
        let has_server = vault.meta.server.is_some();
        let path = vault.dir.clone();
        let v = vault.shared();
        let (cmds, crx) = unbounded_channel::<Cmd>();

        let mut tasks = vec![];
        let (sink, ev) = (self.sink.clone(), v.clone());
        tasks.push(tokio::spawn(async move {
            while let Some((id, u)) = changes.recv().await {
                if ev.lock().await.is_blob(&id) {
                    sink("attachment", Value::Null);
                    continue;
                }
                sink("doc-update", json!({ "id": id, "update": B64.encode(u) }));
            }
        }));
        let (lv, lc) = (v.clone(), cmds.clone());
        tasks.push(tokio::spawn(async move {
            if let Err(err) = local(lv, lc).await {
                eprintln!("local engine stopped: {err:#}");
            }
        }));
        if has_server {
            let (etx, mut erx) = unbounded_channel::<Event>();
            tasks.push(tokio::spawn(run_sync(v.clone(), etx, crx)));
            let (sink, net) = (self.sink.clone(), self.net.clone());
            tasks.push(tokio::spawn(async move {
                while let Some(ev) = erx.recv().await {
                    let payload = match ev {
                        Event::Online => json!({ "state": "online" }),
                        Event::Offline(msg) => json!({ "state": "offline", "msg": msg }),
                        Event::Aware { doc, update } => {
                            sink("aware", json!({ "doc": doc, "update": B64.encode(update) }));
                            continue;
                        }
                    };
                    *net.lock().unwrap() = Some(payload.clone());
                    sink("net", payload);
                }
            }));
        }
        // the daily copy of the notes, while this vault is open
        let (config, bv) = (self.config.clone(), v.clone());
        tasks.push(tokio::spawn(async move {
            loop {
                if let Err(err) = daily_backup(&config, &bv).await {
                    eprintln!("backup failed: {err}");
                }
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
            }
        }));
        let _ = std::fs::write(self.config.join("last_vault"), path.to_string_lossy().as_bytes());
        self.remember_vault(&path);
        *self.net.lock().unwrap() = None;
        // Swap the handle under a short lock scope, then flush the previous vault
        // before stopping its tasks: a switch must not drop pending disk writes the
        // way an app exit would not.
        let old = self.h.lock().await.replace(Handle { v, cmds, tasks });
        if let Some(old) = old {
            if let Err(err) = old.v.lock().await.flush() {
                eprintln!("could not flush previous vault: {err:#}");
            }
            old.tasks.iter().for_each(|t| t.abort());
        }
        Ok(())
    }

    pub async fn with_vault<T>(&self, f: impl FnOnce(&mut Vault, &UnboundedSender<Cmd>) -> anyhow::Result<T>) -> R<T> {
        let g = self.h.lock().await;
        let h = g.as_ref().ok_or("no vault open")?;
        let mut v = h.v.lock().await;
        f(&mut v, &h.cmds).map_err(e)
    }

    /// Edit the open vault, then wake the sync loop so the change goes out.
    async fn edit<T>(&self, f: impl FnOnce(&mut Vault) -> anyhow::Result<T>) -> R<T> {
        self.with_vault(|v, c| {
            let out = f(v)?;
            let _ = c.send(Cmd::Poke);
            Ok(out)
        })
        .await
    }

    /// Write everything still in memory to disk, before the app exits or goes to the background.
    pub async fn flush(&self) {
        if let Some(h) = self.h.lock().await.as_ref() {
            if let Err(err) = h.v.lock().await.flush() {
                eprintln!("could not flush vault: {err:#}");
            }
        }
    }

    /// Reopen the last vault if none is open; returns the open vault and any error opening it.
    async fn app_state(&self) -> R<Value> {
        let mut error = None;
        if self.h.lock().await.is_none() {
            if let Ok(p) = std::fs::read_to_string(self.config.join("last_vault")) {
                let path = p.trim().to_string();
                match Vault::open(Path::new(&path)) {
                    Ok(v) => {
                        if let Err(err) = self.start(v).await {
                            error = Some(json!({ "path": path, "message": err }));
                        }
                    }
                    Err(err) => error = Some(json!({ "path": path, "message": e(err) })),
                }
            }
        }
        let info = self.with_vault(|v, _| Ok(json!({ "path": v.dir.to_string_lossy(), "id": v.meta.vault_id, "server": v.meta.server }))).await.ok();
        Ok(json!({ "vault": info, "error": error }))
    }

    fn vault_dir(&self, main: &str, name: &str) -> R<PathBuf> {
        let name = name.trim();
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
            return Err("invalid vault name".into());
        }
        let _ = std::fs::write(self.config.join("main_folder"), main.trim());
        let dir = Path::new(main.trim()).join(name);
        std::fs::create_dir_all(&dir).map_err(e)?;
        Ok(dir)
    }

    fn lock_path(&self) -> PathBuf {
        self.config.join("lock.json")
    }

    fn read_lock(&self) -> Option<Lock> {
        serde_json::from_slice(&std::fs::read(self.lock_path()).ok()?).ok()
    }

    /// Whether fingerprint unlock is switched on (the platform does the fingerprint itself).
    pub fn biometric_on(&self) -> bool {
        self.read_lock().is_some_and(|l| l.biometric)
    }

    fn check_pin(&self, pin: &str) -> R<bool> {
        let mut fails = self.pin_fails.lock().unwrap();
        if let Some(until) = fails.1.filter(|u| *u > std::time::Instant::now()) {
            return Err(format!("Too many tries. Wait {} s.", (until - std::time::Instant::now()).as_secs() + 1));
        }
        if self.read_lock().is_some_and(|l| pin_hash(&l.salt, pin) == l.hash) {
            *fails = (0, None);
            return Ok(true);
        }
        fails.0 += 1;
        fails.1 = pin_wait(fails.0).map(|d| std::time::Instant::now() + d);
        Ok(false)
    }

    fn set_lock(&self, pin: Option<String>, biometric: bool) -> R<()> {
        let Some(pin) = pin else {
            return match std::fs::remove_file(self.lock_path()) {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(e(err)),
                _ => Ok(()),
            };
        };
        if pin.chars().count() < 4 {
            return Err("use at least 4 digits".into());
        }
        let salt = hex::encode(rand::random::<[u8; 16]>());
        let lock = Lock { hash: pin_hash(&salt, &pin), salt, biometric };
        std::fs::write(self.lock_path(), serde_json::to_vec(&lock).map_err(e)?).map_err(e)
    }

    async fn read_image(&self, path: &str) -> R<String> {
        let rel = image_rel_path(path).ok_or("unsupported image")?;
        let mime = image_mime(rel).ok_or("unsupported image")?;
        let root = self.with_vault(|v, _| Ok(v.dir.clone())).await?;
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

    /// Store a pasted or picked image under attachments/ so it syncs with the vault. Returns its vault path.
    async fn save_attachment(&self, name: &str, data: &str) -> R<String> {
        let bytes = B64.decode(data).map_err(e)?;
        let ext = match image_magic_mime(&bytes).ok_or("not a supported image")? {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => "avif",
        };
        // markdown links break on spaces and brackets, so keep names to plain characters
        let stem: String = Path::new(name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
            .chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).take(60).collect();
        let stem = if stem.trim_matches('-').is_empty() { "image".into() } else { stem };
        self.edit(|v| v.add_attachment(&format!("attachments/{stem}.{ext}"), &bytes)).await
    }

    /// Every command the UI sends to the backend, by name, with its arguments as one JSON object.
    pub async fn call(&self, cmd: &str, a: Value) -> R<Value> {
        let lines = |l: Vec<(usize, String)>| l.into_iter().map(|(n, t)| json!({ "n": n, "t": t })).collect::<Vec<_>>();
        match cmd {
            "app_state" => self.app_state().await,
            "net_state" => to(self.net.lock().unwrap().clone()),
            "default_dir" => {
                let saved = std::fs::read_to_string(self.config.join("main_folder")).ok().map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
                to(saved.unwrap_or_else(|| self.default_main.to_string_lossy().into()))
            }
            "invite_name" => to(rhodon_core::vault::invite_name(&arg::<String>(&a, "invite")?)),
            "list_vaults" => {
                let cur = self.with_vault(|v, _| Ok(v.dir.to_string_lossy().to_string())).await.ok();
                to(self.known_vaults().into_iter().map(|p| {
                    let missing = !Path::new(&p).join(".rhodon/meta.json").exists();
                    json!({ "name": Path::new(&p).file_name().map(|n| n.to_string_lossy().to_string()), "active": cur.as_deref() == Some(p.as_str()), "missing": missing, "path": p })
                }).collect::<Vec<_>>())
            }
            "switch_vault" => {
                let path: String = arg(&a, "path")?;
                if !self.known_vaults().contains(&path) {
                    return Err("unknown vault".into());
                }
                to(self.start(Vault::open(Path::new(&path)).map_err(e)?).await?)
            }
            "create_vault" => {
                let dir = self.vault_dir(&arg::<String>(&a, "main")?, &arg::<String>(&a, "name")?)?;
                let (server, secret) = rhodon_core::default_server().unzip();
                let mut v = Vault::create(&dir, server, secret).map_err(e)?;
                v.scan_disk().map_err(e)?;
                to(self.start(v).await?)
            }
            "join_vault" => {
                let dir = self.vault_dir(&arg::<String>(&a, "main")?, &arg::<String>(&a, "name")?)?;
                to(self.start(Vault::join(&dir, &arg::<String>(&a, "invite")?).map_err(e)?).await?)
            }
            "note_index" => to(self.with_vault(|v, _| Ok(v.entries().into_iter().filter(|(_, p)| !rhodon_core::vault::is_canvas(p)).map(|(id, path)| json!({ "path": path, "headings": headings(&v.text(&id)) })).collect::<Vec<_>>())).await?),
            "list_files" => to(self.with_vault(|v, _| Ok(v.entries().into_iter().map(|(id, path)| json!({ "id": id, "path": path })).collect::<Vec<_>>())).await?),
            "open_doc" => {
                let id: String = arg(&a, "id")?;
                to(self.with_vault(|v, _| {
                    if !rhodon_core::vault::valid_id(&id) {
                        anyhow::bail!("bad id");
                    }
                    Ok(B64.encode(v.full_state_of(&id)))
                }).await?)
            }
            "doc_update" => {
                let (id, bytes) = (arg::<String>(&a, "id")?, B64.decode(arg::<String>(&a, "update")?).map_err(e)?);
                to(self.edit(|v| v.apply_ui(&id, &bytes)).await?)
            }
            "aware_update" => {
                let (doc, update) = (arg::<String>(&a, "doc")?, B64.decode(arg::<String>(&a, "update")?).map_err(e)?);
                to(self.with_vault(|_, c| {
                    let _ = c.send(Cmd::Aware { doc, update });
                    Ok(())
                }).await?)
            }
            "save_attachment" => to(self.save_attachment(&arg::<String>(&a, "name")?, &arg::<String>(&a, "data")?).await?),
            "read_image" => to(self.read_image(&arg::<String>(&a, "path")?).await?),
            "create_file" => {
                let path: String = arg(&a, "path")?;
                to(self.edit(|v| v.create_file(&path)).await?)
            }
            "rename_file" => {
                let (id, path) = (arg::<String>(&a, "id")?, arg::<String>(&a, "path")?);
                to(self.edit(|v| v.rename_file(&id, &path)).await?)
            }
            "delete_file" => {
                let id: String = arg(&a, "id")?;
                to(self.edit(|v| v.delete_file(&id)).await?)
            }
            "create_dir" => {
                let path: String = arg(&a, "path")?;
                to(self.edit(|v| v.create_dir(&path)).await?)
            }
            "rename_dir" => {
                let (from, to_) = (arg::<String>(&a, "from")?, arg::<String>(&a, "to")?);
                to(self.edit(|v| v.rename_dir(&from, &to_)).await?)
            }
            "delete_dir" => {
                let path: String = arg(&a, "path")?;
                to(self.edit(|v| v.delete_dir(&path)).await?)
            }
            "list_dirs" => to(self.with_vault(|v, _| Ok(v.dirs().into_iter().collect::<Vec<_>>())).await?),
            "list_trash" => to(self.with_vault(|v, _| Ok(v.list_trash())).await?),
            "restore_trash" => {
                let key: String = arg(&a, "key")?;
                to(self.edit(|v| v.restore_trash(&key)).await?)
            }
            "purge_trash" => {
                let key: String = arg(&a, "key")?;
                to(self.with_vault(|v, _| v.purge_trash(&key)).await?)
            }
            "empty_trash" => to(self.with_vault(|v, _| v.empty_trash()).await?),
            "export_vault" => {
                let path: String = arg(&a, "path")?;
                to(self.with_vault(|v, _| v.export_markdown(Path::new(&path))).await?)
            }
            "import_folder" => {
                let path: String = arg(&a, "path")?;
                to(self.edit(|v| v.import_markdown(Path::new(&path))).await?)
            }
            "search" => {
                let q: String = arg(&a, "q")?;
                to(self.with_vault(|v, _| Ok(v.search(&q).into_iter().map(|(id, path, l, count)| json!({ "id": id, "path": path, "lines": lines(l), "count": count })).collect::<Vec<_>>())).await?)
            }
            "backlinks" => {
                let path: String = arg(&a, "path")?;
                to(self.with_vault(|v, _| Ok(v.backlinks(&path).into_iter().map(|(id, path, l)| json!({ "id": id, "path": path, "lines": lines(l) })).collect::<Vec<_>>())).await?)
            }
            "invite" => to(self.with_vault(|v, _| v.invite()).await?),
            "history" => {
                let id: String = arg(&a, "id")?;
                to(self.with_vault(|v, _| Ok(v.history(&id))).await?)
            }
            "version_text" => {
                let (id, ts) = (arg::<String>(&a, "id")?, arg::<u64>(&a, "ts")?);
                to(self.with_vault(|v, _| v.version_text(&id, ts)).await?)
            }
            "restore_version" => {
                let (id, ts) = (arg::<String>(&a, "id")?, arg::<u64>(&a, "ts")?);
                to(self.edit(|v| v.restore_version(&id, ts)).await?)
            }
            "backup_state" => {
                let b = read_backup(&self.config);
                let name = self.with_vault(|v, _| Ok(v.dir.file_name().map(|n| n.to_string_lossy().to_string()))).await.ok().flatten();
                let last = b.dir.as_ref().zip(name).and_then(|(d, n)| backups(&Path::new(d).join(n)).pop());
                Ok(json!({ "dir": b.dir, "keep": b.keep, "last": last }))
            }
            "set_backup" => {
                let dir: Option<String> = arg(&a, "dir")?;
                let b = Backup { dir: dir.filter(|d| !d.trim().is_empty()), ..read_backup(&self.config) };
                std::fs::write(self.config.join("backup.json"), serde_json::to_vec(&b).map_err(e)?).map_err(e)?;
                let v = self.h.lock().await.as_ref().map(|h| h.v.clone()).ok_or("no vault open")?;
                to(daily_backup(&self.config, &v).await?)
            }
            "lock_state" => {
                let lock = self.read_lock();
                Ok(json!({ "enabled": lock.is_some(), "biometric": lock.is_some_and(|l| l.biometric) }))
            }
            "set_lock" => to(self.set_lock(arg(&a, "pin")?, arg::<Option<bool>>(&a, "biometric")?.unwrap_or(false))?),
            "set_lock_biometric" => {
                let mut lock = self.read_lock().ok_or("the app lock is off")?;
                lock.biometric = arg(&a, "on")?;
                to(std::fs::write(self.lock_path(), serde_json::to_vec(&lock).map_err(e)?).map_err(e)?)
            }
            "check_pin" => to(self.check_pin(&arg::<String>(&a, "pin")?)?),
            _ => Err(format!("unknown command {cmd}")),
        }
    }
}

/// Where the daily copy of the notes goes, and how many days to keep.
#[derive(Serialize, Deserialize)]
struct Backup {
    dir: Option<String>,
    keep: usize,
}

fn read_backup(config: &Path) -> Backup {
    std::fs::read(config.join("backup.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Backup { dir: None, keep: 14 })
}

/// Dated copies under one vault's backup folder, oldest first.
fn backups(root: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(root).into_iter().flatten().flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.len() == 10 && n.as_bytes()[4] == b'-' && n.as_bytes()[7] == b'-')
        .collect();
    v.sort();
    v
}

/// The date of a unix time as YYYY-MM-DD (UTC), by Howard Hinnant's civil-from-days.
fn date(secs: u64) -> String {
    let z = (secs / 86400) as i64 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{m:02}-{d:02}", yoe + era * 400 + i64::from(m <= 2))
}

/// Once a day, write the open vault as plain markdown to <backup dir>/<vault>/<date>/ and
/// keep the newest `keep` copies. Returns the folder written, if any.
async fn daily_backup(config: &Path, v: &Shared) -> R<Option<String>> {
    let b = read_backup(config);
    let Some(dir) = b.dir else { return Ok(None) };
    let mut v = v.lock().await;
    let name = v.dir.file_name().ok_or("vault has no name")?.to_string_lossy().to_string();
    let root = Path::new(&dir).join(name);
    let today = date(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(e)?.as_secs());
    if backups(&root).contains(&today) {
        return Ok(None);
    }
    let out = root.join(&today);
    v.export_markdown(&out).map_err(e)?;
    let all = backups(&root);
    for old in all.iter().take(all.len().saturating_sub(b.keep.max(1))) {
        let _ = std::fs::remove_dir_all(root.join(old));
    }
    Ok(Some(out.to_string_lossy().into()))
}

// App lock: a salted PIN hash (and the fingerprint choice) in the config folder.
// It hides the notes from someone holding the unlocked device; the vault files themselves stay readable on disk.
#[derive(Serialize, Deserialize)]
struct Lock {
    salt: String,
    hash: String,
    biometric: bool,
}

fn pin_hash(salt: &str, pin: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!("{salt}:{pin}")))
}

// from the fifth wrong PIN on, each try waits twice as long: 30 s, 60 s, 120 s...
fn pin_wait(fails: u32) -> Option<std::time::Duration> {
    (fails >= 5).then(|| std::time::Duration::from_secs(30 << (fails - 5).min(10)))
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
    fn dates() {
        assert_eq!(date(0), "1970-01-01");
        assert_eq!(date(951_782_400), "2000-02-29");
        assert_eq!(date(1_797_523_358), "2026-12-17");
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
