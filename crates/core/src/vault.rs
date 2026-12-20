use crate::crypto::Key;
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64U}, Engine};
use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use std::path::{Component, Path, PathBuf};
use yrs::updates::{decoder::Decode, encoder::Encode};
use yrs::types::ToJson;
use yrs::{Any, Doc, GetString, Map, MapPrelim, Origin, Out, ReadTxn, Snapshot, StateVector, Text, Transact, Update};

pub const MANIFEST: &str = "manifest";

#[derive(Serialize, Deserialize, Default)]
pub struct Meta {
    pub vault_id: String,
    pub vault_key: String,
    pub epoch: u8,
    pub device_key: String,
    #[serde(skip)]
    pub server: Option<String>,
    pub join_token: Option<String>,
    #[serde(skip)]
    pub server_secret: Option<String>,
    pub last_seq: u64,
    pub pushed: BTreeMap<String, String>,
    pub synced: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
struct Invite {
    v: String,
    k: String,
    t: Option<String>,
    s: Option<String>,
    e: u8,
    #[serde(default)]
    n: Option<String>,
}

fn parse_invite(invite: &str) -> Result<Invite> {
    let raw = invite.strip_prefix("rhodon1:").context("not a rhodon invite")?;
    Ok(serde_json::from_slice(&B64U.decode(raw)?)?)
}

pub fn invite_name(invite: &str) -> Option<String> {
    parse_invite(invite).ok()?.n
}

// pushed/sv_hex hold a yrs Snapshot (state vector + delete set): deletions don't move the state vector alone.
pub struct Pending {
    pub doc: String,
    pub diff: Vec<u8>,
    pub sv_hex: String,
}

pub type Shared = std::sync::Arc<tokio::sync::Mutex<Vault>>;

pub struct Vault {
    pub dir: PathBuf,
    pub meta: Meta,
    docs: HashMap<String, Doc>,
    dirty: HashSet<String>,
    changes: UnboundedSender<(String, Vec<u8>)>,
    changes_rx: Option<UnboundedReceiver<(String, Vec<u8>)>>,
    lock_depth: usize,
}

fn rand_hex(n: usize) -> String {
    (0..n).map(|_| format!("{:02x}", rand::random::<u8>())).collect()
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn safe_path(p: &str) -> bool {
    !p.is_empty() && Path::new(p).components().all(|c| matches!(c, Component::Normal(_)))
        && !p.split('/').any(|s| s.starts_with('.'))
}

fn prune_empty(root: &Path, rel: &str, keep: &std::collections::BTreeSet<String>) {
    let mut p = Path::new(rel).parent();
    while let Some(d) = p.filter(|d| !d.as_os_str().is_empty()) {
        if keep.contains(d.to_string_lossy().as_ref()) || std::fs::remove_dir(root.join(d)).is_err() {
            break;
        }
        p = d.parent();
    }
}

fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("rhodon-tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

const TRASH_LIMIT: usize = 200;
/// Note history: a new version at most this often while a note keeps changing, and this many kept per note.
const HISTORY_EVERY: u64 = 600;
const HISTORY_LIMIT: usize = 100;
/// A scan that finds at least this many notes missing, and more than half of them, puts them back instead of deleting.
const MASS_DELETE: usize = 3;
const IMPORT_SIZE_LIMIT: u64 = 2 * 1024 * 1024;

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[derive(Serialize, Deserialize)]
struct TrashEntry {
    id: String,
    path: String,
    text: String,
    deleted_at: u64,
}

/// A saved version of a note (see `Vault::history`).
#[derive(Serialize)]
pub struct Version {
    pub ts: u64,
    pub size: u64,
}

/// A note kept in the local trash after it was deleted.
#[derive(Serialize)]
pub struct Trashed {
    pub key: String,
    pub path: String,
    pub deleted_at: u64,
}

/// The calendar's fixed doc id (not a note in the manifest) and its file in exports and backups.
const CALENDAR: &str = "calendar";
const CALENDAR_FILE: &str = "calendar.json";

#[derive(Serialize)]
pub struct ExportReport {
    pub notes: usize,
    pub folders: usize,
}

#[derive(Serialize)]
pub struct ImportReport {
    pub imported: usize,
    pub folders: usize,
    pub skipped: usize,
}

fn collect_md(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>, skipped: &mut usize) -> Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let ft = e.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            collect_md(root, &p, out, skipped)?;
        } else if p.extension().is_some_and(|x| x == "md") {
            if e.metadata().map(|m| m.len() > IMPORT_SIZE_LIMIT).unwrap_or(true) {
                *skipped += 1;
                continue;
            }
            out.push((p.strip_prefix(root)?.to_string_lossy().replace('\\', "/"), p));
        }
    }
    Ok(())
}

fn collect_dirs(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        if e.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let ft = e.file_type()?;
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let p = e.path();
        out.push(p.strip_prefix(root)?.to_string_lossy().replace('\\', "/"));
        collect_dirs(root, &p, out)?;
    }
    Ok(())
}

/// Largest image that syncs: a sealed update must fit in one 16 MB websocket message.
pub const ATTACHMENT_LIMIT: u64 = 8 * 1024 * 1024;

/// Images sync next to notes as attachments; everything else in the folder stays local.
pub fn is_image(path: &str) -> bool {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif")
}

/// Whiteboards sit in the tree next to notes; their doc holds maps of nodes and edges instead of text.
pub fn is_canvas(path: &str) -> bool {
    path.ends_with(".canvas")
}

/// JSON with object keys sorted, so a whiteboard's file only changes when the board does.
fn sorted_json(a: &Any, out: &mut String) {
    match a {
        Any::Map(m) => {
            let mut keys: Vec<_> = m.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k.as_str()).unwrap_or_default());
                out.push(':');
                sorted_json(&m[k], out);
            }
            out.push('}');
        }
        Any::Array(xs) => {
            out.push('[');
            for (i, x) in xs.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                sorted_json(x, out);
            }
            out.push(']');
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>, imgs: &mut HashSet<String>) -> Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        if e.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let p = e.path();
        let rel = || Ok::<_, anyhow::Error>(p.strip_prefix(root)?.to_string_lossy().replace('\\', "/"));
        if e.file_type()?.is_dir() {
            walk(root, &p, out, imgs)?;
        } else if p.extension().is_some_and(|x| x == "md" || x == "canvas") {
            if let Ok(s) = std::fs::read_to_string(&p) {
                out.insert(rel()?, s);
            }
        } else if is_image(&rel()?) {
            imgs.insert(rel()?);
        }
    }
    Ok(())
}

fn conflict_name(path: &str, id: &str) -> String {
    let tag = &id[..id.len().min(6)];
    match path.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem} (conflict-{tag}).{ext}"),
        None => format!("{path} (conflict-{tag})"),
    }
}

fn set_text(doc: &Doc, new: &str) {
    let t = doc.get_or_insert_text("t");
    let mut txn = doc.transact_mut();
    let old = t.get_string(&txn);
    let (o, n): (Vec<char>, Vec<char>) = (old.chars().collect(), new.chars().collect());
    let max = o.len().min(n.len());
    let p = (0..max).take_while(|&i| o[i] == n[i]).count();
    let s = (0..max - p).take_while(|&i| o[o.len() - 1 - i] == n[n.len() - 1 - i]).count();
    let bp: usize = o[..p].iter().map(|c| c.len_utf8()).sum();
    let del: usize = o[p..o.len() - s].iter().map(|c| c.len_utf8()).sum();
    let ins: String = n[p..n.len() - s].iter().collect();
    if del > 0 {
        t.remove_range(&mut txn, bp as u32, del as u32);
    }
    if !ins.is_empty() {
        t.insert(&mut txn, bp as u32, &ins);
    }
}

impl Vault {
    fn rdir(dir: &Path) -> PathBuf {
        dir.join(".rhodon")
    }

    fn fresh(dir: &Path, vault_id: String, key: &Key, epoch: u8, server: Option<String>, token: Option<String>) -> Result<Self> {
        std::fs::create_dir_all(Self::rdir(dir).join("docs"))?;
        if Self::rdir(dir).join("meta.json").exists() {
            bail!("{} is already a vault", dir.display());
        }
        let meta = Meta {
            vault_id,
            vault_key: hex::encode(key),
            epoch,
            device_key: hex::encode(rand::random::<[u8; 32]>()),
            server,
            join_token: token,
            ..Default::default()
        };
        let v = Vault::new(dir, meta);
        v.save_meta()?;
        Ok(v)
    }

    pub fn create(dir: &Path, server: Option<String>, server_secret: Option<String>) -> Result<Self> {
        let token = server.as_ref().map(|_| rand_hex(16));
        let mut v = Self::fresh(dir, rand_hex(16), &rand::random(), 0, server, token)?;
        v.meta.server_secret = server_secret;
        v.save_meta()?;
        Ok(v)
    }

    pub fn join(dir: &Path, invite: &str) -> Result<Self> {
        let i = parse_invite(invite)?;
        let key: Key = hex::decode(i.k)?.try_into().map_err(|_| anyhow::anyhow!("bad key"))?;
        Self::fresh(dir, i.v, &key, i.e, i.s, i.t)
    }

    pub fn open(dir: &Path) -> Result<Self> {
        let raw = std::fs::read(Self::rdir(dir).join("meta.json")).context("not a rhodon vault (run `rhodon init`)")?;
        let meta: Meta = serde_json::from_slice(&raw)?;
        let mut v = Vault::new(dir, meta);
        for e in std::fs::read_dir(Self::rdir(dir).join("docs"))? {
            let p = e?.path();
            let id = p.file_stem().unwrap().to_string_lossy().to_string();
            if p.extension().is_some_and(|x| x == "yrs") && valid_id(&id) {
                let d = Doc::new();
                d.transact_mut().apply_update(Update::decode_v1(&std::fs::read(&p)?)?)?;
                v.track(&id, &d);
                v.docs.insert(id, d);
            }
        }
        Ok(v)
    }

    pub fn shared(self) -> Shared {
        std::sync::Arc::new(tokio::sync::Mutex::new(self))
    }

    /// Stream of (doc id, update bytes) for every change not made through `apply_ui`.
    pub fn take_changes(&mut self) -> Option<UnboundedReceiver<(String, Vec<u8>)>> {
        self.changes_rx.take()
    }

    fn new(dir: &Path, meta: Meta) -> Self {
        let (changes, rx) = unbounded_channel();
        Vault { dir: dir.to_path_buf(), meta, docs: HashMap::new(), dirty: HashSet::new(), changes, changes_rx: Some(rx), lock_depth: 0 }
    }

    fn track(&self, id: &str, doc: &Doc) {
        let (tx, id) = (self.changes.clone(), id.to_string());
        let ui = Origin::from("ui");
        if let Ok(sub) = doc.observe_update_v1(move |txn, e| {
            if txn.origin() != Some(&ui) {
                let _ = tx.send((id.clone(), e.update.clone()));
            }
        }) {
            // forgotten on purpose: the observer must live as long as the doc (Subscription is !Send)
            std::mem::forget(sub);
        }
    }

    pub fn set_server(&mut self, server: Option<String>, secret: Option<String>) -> Result<()> {
        self.meta.server = server;
        if secret.is_some() {
            self.meta.server_secret = secret;
        }
        if self.meta.server.is_some() && self.meta.join_token.is_none() {
            self.meta.join_token = Some(rand_hex(16));
        }
        self.save_meta()
    }

    pub fn invite(&self) -> Result<String> {
        let i = Invite {
            v: self.meta.vault_id.clone(),
            k: self.meta.vault_key.clone(),
            t: self.meta.join_token.clone(),
            s: self.meta.server.clone(),
            e: self.meta.epoch,
            n: self.dir.file_name().map(|n| n.to_string_lossy().into()),
        };
        Ok(format!("rhodon1:{}", B64U.encode(serde_json::to_vec(&i)?)))
    }

    pub fn key(&self) -> Key {
        hex::decode(&self.meta.vault_key).unwrap().try_into().unwrap()
    }

    pub fn signing(&self) -> SigningKey {
        SigningKey::from_bytes(&hex::decode(&self.meta.device_key).unwrap().try_into().unwrap())
    }

    pub fn device_pub(&self) -> String {
        B64.encode(self.signing().verifying_key().to_bytes())
    }

    pub fn save_meta(&self) -> Result<()> {
        write_atomic(&Self::rdir(&self.dir).join("meta.json"), &serde_json::to_vec_pretty(&self.meta)?)
    }

    pub fn doc(&mut self, id: &str) -> Doc {
        if !self.docs.contains_key(id) {
            let d = Doc::new();
            self.track(id, &d);
            self.docs.insert(id.to_string(), d);
        }
        self.docs[id].clone()
    }

    fn save_doc(&mut self, id: &str) -> Result<()> {
        self.locked(|v| {
            v.reload(Some(id))?;
            let bytes = v.full_state(id);
            write_atomic(&Self::rdir(&v.dir).join("docs").join(format!("{id}.yrs")), &bytes)
        })
    }

    /// Cross-process lock on the vault folder: the app, the MCP and the CLI can share one folder. Re-entrant.
    fn locked<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let held = if self.lock_depth == 0 {
            let l = std::fs::File::create(Self::rdir(&self.dir).join("vault.lock"))?;
            l.lock()?;
            Some(l)
        } else {
            None
        };
        self.lock_depth += 1;
        let r = f(self);
        self.lock_depth -= 1;
        drop(held);
        r
    }

    /// Merge what other processes saved into the in-memory docs (CRDT merge, so stale state is harmless).
    /// shortcut: meta.json (pushed/last_seq) is not merged, worst case is a redundant push or pull.
    fn reload(&mut self, only: Option<&str>) -> Result<()> {
        let docs = Self::rdir(&self.dir).join("docs");
        let files: Vec<PathBuf> = match only {
            Some(id) => vec![docs.join(format!("{id}.yrs"))],
            None => std::fs::read_dir(&docs)?.flatten().map(|e| e.path()).collect(),
        };
        for p in files {
            let id = p.file_stem().unwrap().to_string_lossy().to_string();
            if p.extension().is_some_and(|x| x == "yrs") && valid_id(&id) {
                if let Ok(raw) = std::fs::read(&p) {
                    let u = Update::decode_v1(&raw)?;
                    self.doc(&id).transact_mut().apply_update(u)?;
                }
            }
        }
        Ok(())
    }

    pub fn full_state(&mut self, id: &str) -> Vec<u8> {
        self.doc(id).transact().encode_state_as_update_v1(&StateVector::default())
    }

    pub fn doc_ids(&self) -> Vec<String> {
        let mut v: Vec<_> = self.docs.keys().cloned().collect();
        v.sort();
        v
    }

    fn sv_hex(&mut self, id: &str) -> String {
        hex::encode(self.doc(id).transact().snapshot().encode_v1())
    }

    pub fn apply(&mut self, id: &str, update: &[u8]) -> Result<()> {
        self.apply_as(id, update, false)
    }

    /// Update made by the editor: not echoed back through `take_changes`.
    pub fn apply_ui(&mut self, id: &str, update: &[u8]) -> Result<()> {
        self.apply_as(id, update, true)
    }

    fn apply_as(&mut self, id: &str, update: &[u8], ui: bool) -> Result<()> {
        if !valid_id(id) {
            bail!("bad doc id");
        }
        let update = Update::decode_v1(update)?;
        // the text a note had before its first change is its first version
        if !self.history_dir(id).exists() {
            self.snapshot_as(id, true);
        }
        let before = self.sv_hex(id);
        let empty = self.doc(id).transact().state_vector().is_empty();
        let was_clean = self.meta.pushed.get(id).map_or(empty, |p| *p == before);
        {
            let d = self.doc(id);
            let mut txn = if ui { d.transact_mut_with("ui") } else { d.transact_mut() };
            txn.apply_update(update)?;
        }
        if was_clean && !ui {
            let after = self.sv_hex(id);
            self.meta.pushed.insert(id.to_string(), after);
        }
        self.dirty.insert(id.to_string());
        Ok(())
    }

    /// Persist dirty docs and project them to files. Cheap when nothing is dirty.
    pub fn flush(&mut self) -> Result<()> {
        if self.dirty.is_empty() {
            return Ok(());
        }
        for id in std::mem::take(&mut self.dirty) {
            self.save_doc(&id)?;
            self.snapshot(&id);
        }
        self.write_disk()
    }

    pub fn full_state_of(&mut self, id: &str) -> Vec<u8> {
        self.full_state(id)
    }

    fn add_file_with(&mut self, path: &str, text: &str) -> Result<String> {
        let path = if path.ends_with(".md") || is_canvas(path) { path.to_string() } else { format!("{path}.md") };
        if !safe_path(&path) {
            bail!("invalid path");
        }
        if self.entries().values().any(|p| *p == path) {
            bail!("{path} already exists");
        }
        let id = rand_hex(8);
        self.manifest_set(&id, Some(&path))?;
        let d = self.doc(&id);
        set_text(&d, text);
        self.dirty.insert(id.clone());
        Ok(id)
    }

    pub fn create_file(&mut self, path: &str) -> Result<String> {
        let id = self.add_file_with(path, "")?;
        self.write_disk()?;
        Ok(id)
    }

    pub fn rename_file(&mut self, id: &str, path: &str) -> Result<()> {
        // a note stays a note and a whiteboard a whiteboard
        let canvas = self.entries().get(id).is_some_and(|p| is_canvas(p));
        if !safe_path(path) || !(if canvas { is_canvas(path) } else { path.ends_with(".md") }) {
            bail!("invalid path");
        }
        if self.entries().values().any(|p| p == path) {
            bail!("{path} already exists");
        }
        self.manifest_set(id, Some(path))?;
        self.write_disk()
    }

    pub fn delete_file(&mut self, id: &str) -> Result<()> {
        self.push_trash(id);
        self.manifest_set(id, None)?;
        self.write_disk()
    }

    fn trash_dir(&self) -> PathBuf {
        Self::rdir(&self.dir).join("trash")
    }

    fn trash_path(&self, key: &str) -> Result<PathBuf> {
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            bail!("invalid trash entry");
        }
        Ok(self.trash_dir().join(format!("{key}.json")))
    }

    /// Best-effort local copy of a note about to be deleted. Deleting still syncs.
    fn push_trash(&mut self, id: &str) {
        let Some(path) = self.entries().get(id).cloned() else { return };
        self.trash_note(id, &path);
    }

    /// Keep a deleted note's last text in this device's trash, whoever deleted it
    /// (this app, a file manager, or another device). Once per deletion.
    fn trash_note(&mut self, id: &str, path: &str) {
        let entry = TrashEntry { id: id.to_string(), path: path.to_string(), text: self.content(id, path), deleted_at: now_secs() };
        let dir = self.trash_dir();
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let already = std::fs::read_dir(&dir).into_iter().flatten().flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(&format!("-{id}.json")))
            .filter_map(|e| serde_json::from_slice::<TrashEntry>(&std::fs::read(e.path()).ok()?).ok())
            .any(|t| t.text == entry.text);
        if already {
            return;
        }
        let name = format!("{}-{id}.json", entry.deleted_at);
        if let Ok(bytes) = serde_json::to_vec(&entry) {
            if let Err(err) = write_atomic(&dir.join(&name), &bytes) {
                eprintln!("could not save trash entry: {err:#}");
            }
        }
        let mut names: Vec<String> = std::fs::read_dir(&dir).into_iter().flatten().flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.ends_with(".json"))
            .collect();
        if names.len() > TRASH_LIMIT {
            names.sort();
            for n in &names[..names.len() - TRASH_LIMIT] {
                let _ = std::fs::remove_file(dir.join(n));
            }
        }
    }

    fn history_dir(&self, id: &str) -> PathBuf {
        Self::rdir(&self.dir).join("history").join(id)
    }

    /// Saved versions of a note, oldest first: (timestamp, file). "<ts>.md" follows the note's
    /// edits for a while; "<ts>.kept.md" is never replaced.
    fn versions(&self, id: &str) -> Vec<(u64, PathBuf)> {
        let mut v: Vec<(u64, PathBuf)> = std::fs::read_dir(self.history_dir(id)).into_iter().flatten().flatten()
            .filter_map(|e| {
                let n = e.file_name().into_string().ok()?;
                let ts = n.strip_suffix(".kept.md").or_else(|| n.strip_suffix(".md"))?;
                Some((ts.parse().ok()?, e.path()))
            })
            .collect();
        v.sort();
        v
    }

    /// Keep the note's current text as a version on this device. The newest version follows
    /// the note until it is HISTORY_EVERY old, then a new one starts; `keep` pins this one.
    fn snapshot_as(&mut self, id: &str, keep: bool) {
        // shortcut: whiteboards keep no versions; they need their own design if wanted
        if !valid_id(id) || !self.entries().get(id).is_some_and(|p| p.ends_with(".md")) {
            return;
        }
        let text = self.text(id);
        let versions = self.versions(id);
        let mut now = now_secs();
        if let Some((ts, last)) = versions.last() {
            if std::fs::read_to_string(last).ok().as_deref() == Some(text.as_str()) {
                if keep && !last.to_string_lossy().ends_with(".kept.md") {
                    let _ = std::fs::rename(last, last.with_extension("kept.md"));
                }
                return;
            }
            let following = !last.to_string_lossy().ends_with(".kept.md");
            if following && now.saturating_sub(*ts) < HISTORY_EVERY {
                let _ = std::fs::remove_file(last);
            }
            now = now.max(ts + 1);
        }
        let dir = self.history_dir(id);
        let name = if keep { format!("{now}.kept.md") } else { format!("{now}.md") };
        if std::fs::create_dir_all(&dir).is_err() || write_atomic(&dir.join(name), text.as_bytes()).is_err() {
            return;
        }
        let versions = self.versions(id);
        for (_, p) in versions.iter().take(versions.len().saturating_sub(HISTORY_LIMIT)) {
            let _ = std::fs::remove_file(p);
        }
    }

    fn snapshot(&mut self, id: &str) {
        self.snapshot_as(id, false)
    }

    /// The note's saved versions, newest first.
    pub fn history(&self, id: &str) -> Vec<Version> {
        if !valid_id(id) {
            return vec![];
        }
        self.versions(id).into_iter().rev().map(|(ts, p)| Version { ts, size: std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) }).collect()
    }

    pub fn version_text(&self, id: &str, ts: u64) -> Result<String> {
        if !valid_id(id) {
            bail!("bad id");
        }
        let dir = self.history_dir(id);
        std::fs::read_to_string(dir.join(format!("{ts}.md"))).or_else(|_| std::fs::read_to_string(dir.join(format!("{ts}.kept.md")))).context("version not found")
    }

    /// Put an older version back as the note's text; the change syncs like an edit,
    /// and the text it replaces stays in the history.
    pub fn restore_version(&mut self, id: &str, ts: u64) -> Result<()> {
        let old = self.version_text(id, ts)?;
        // the text being replaced stays as a kept version, so the restore can be undone
        self.snapshot_as(id, true);
        set_text(&self.doc(id), &old);
        self.dirty.insert(id.to_string());
        self.flush()
    }

    pub fn list_trash(&self) -> Vec<Trashed> {
        let dir = self.trash_dir();
        let mut out = Vec::new();
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(key) = name.strip_suffix(".json") else { continue };
            let Ok(bytes) = std::fs::read(e.path()) else { continue };
            let Ok(t) = serde_json::from_slice::<TrashEntry>(&bytes) else { continue };
            out.push(Trashed { key: key.to_string(), path: t.path, deleted_at: t.deleted_at });
        }
        out.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at).then_with(|| b.key.cmp(&a.key)));
        out
    }

    fn read_trash(&self, key: &str) -> Result<TrashEntry> {
        let p = self.trash_path(key)?;
        let bytes = std::fs::read(&p).context("trash entry not found")?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// Restore a trashed note as a new note: the original id carries a CRDT
    /// tombstone, so it cannot be resurrected under the same id.
    pub fn restore_trash(&mut self, key: &str) -> Result<String> {
        let entry = self.read_trash(key)?;
        let mut path = if safe_path(&entry.path) && (entry.path.ends_with(".md") || is_canvas(&entry.path)) {
            entry.path.clone()
        } else {
            format!("restored-{}.md", &entry.id[..entry.id.len().min(6)])
        };
        if self.entries().values().any(|p| *p == path) {
            path = conflict_name(&path, &rand_hex(4));
        }
        let id = if is_canvas(&path) {
            let id = self.add_file_with(&path, "")?;
            self.set_board(&id, &entry.text)?;
            id
        } else {
            self.add_file_with(&path, &entry.text)?
        };
        if let Ok(p) = self.trash_path(key) {
            let _ = std::fs::remove_file(p);
        }
        self.flush()?;
        Ok(id)
    }

    pub fn purge_trash(&mut self, key: &str) -> Result<()> {
        std::fs::remove_file(self.trash_path(key)?)?;
        Ok(())
    }

    pub fn empty_trash(&mut self) -> Result<usize> {
        let dir = self.trash_dir();
        let mut n = 0;
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if std::fs::remove_file(e.path()).is_ok() {
                n += 1;
            }
        }
        Ok(n)
    }

    /// Write every note as plain markdown into `dest`, keeping the folder layout
    /// and creating the vault's folders, including empty ones.
    pub fn export_markdown(&mut self, dest: &Path) -> Result<ExportReport> {
        std::fs::create_dir_all(dest).context("could not create the export folder")?;
        let root = std::fs::canonicalize(&self.dir).unwrap_or_else(|_| self.dir.clone());
        let target = std::fs::canonicalize(dest)?;
        if target.starts_with(&root) {
            bail!("choose a folder outside the vault");
        }
        let mut report = ExportReport { notes: 0, folders: 0 };
        for dir in self.dirs() {
            if !safe_path(&dir) {
                continue;
            }
            std::fs::create_dir_all(target.join(&dir))?;
            report.folders += 1;
        }
        for (id, path) in self.entries() {
            if !safe_path(&path) {
                continue;
            }
            let full = target.join(&path);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent)?;
            }
            write_atomic(&full, self.content(&id, &path).as_bytes())?;
            report.notes += 1;
        }
        for (id, path) in self.attachments() {
            let bytes = self.blob(&id);
            if safe_path(&path) && !bytes.is_empty() {
                write_atomic(&target.join(&path), &bytes)?;
            }
        }
        if let Some(json) = self.calendar_json() {
            write_atomic(&target.join(CALENDAR_FILE), json.as_bytes())?;
        }
        Ok(report)
    }

    /// The calendar doc as JSON ({events, settings, script}), or None while it is empty.
    fn calendar_json(&mut self) -> Option<String> {
        let d = self.doc(CALENDAR);
        let (events, settings, script) = (d.get_or_insert_map("events"), d.get_or_insert_map("settings"), d.get_or_insert_text("script"));
        let txn = d.transact();
        let script = script.get_string(&txn);
        if events.len(&txn) == 0 && script.is_empty() {
            return None;
        }
        let all: HashMap<String, Any> = [("events".to_string(), events.to_json(&txn)), ("settings".to_string(), settings.to_json(&txn)), ("script".to_string(), Any::from(script))].into_iter().collect();
        let mut out = String::new();
        sorted_json(&Any::from(all), &mut out);
        Some(out)
    }

    /// Merge an exported calendar.json back in: events and settings this vault lacks, and the script if ours is empty.
    /// Returns how many things it added.
    fn merge_calendar(&mut self, json: &str) -> Result<usize> {
        let Any::Map(top) = Any::from_json(json)? else { bail!("not a calendar") };
        let d = self.doc(CALENDAR);
        let (events, settings, script) = (d.get_or_insert_map("events"), d.get_or_insert_map("settings"), d.get_or_insert_text("script"));
        let mut txn = d.transact_mut();
        let mut added = 0;
        if let Some(Any::Map(all)) = top.get("events") {
            for (k, ev) in all.iter() {
                if events.get(&txn, k).is_some() {
                    continue;
                }
                match ev {
                    Any::Map(f) => { events.insert(&mut txn, k.as_str(), f.as_ref().clone().into_iter().collect::<MapPrelim>()); }
                    other => { events.insert(&mut txn, k.as_str(), other.clone()); }
                }
                added += 1;
            }
        }
        if let Some(Any::Map(all)) = top.get("settings") {
            for (k, v) in all.iter() {
                if settings.get(&txn, k).is_none() {
                    settings.insert(&mut txn, k.as_str(), v.clone());
                    added += 1;
                }
            }
        }
        if let Some(Any::String(s)) = top.get("script") {
            if script.len(&txn) == 0 && !s.is_empty() {
                script.insert(&mut txn, 0, s);
                added += 1;
            }
        }
        drop(txn);
        self.dirty.insert(CALENDAR.to_string());
        Ok(added)
    }

    /// Add every markdown file and folder from `src`, keeping relative paths.
    /// Folders are recreated even when empty; existing notes are left alone
    /// and reported as skipped.
    pub fn import_markdown(&mut self, src: &Path) -> Result<ImportReport> {
        let root = std::fs::canonicalize(src).context("folder not found")?;
        let vault_root = std::fs::canonicalize(&self.dir).unwrap_or_else(|_| self.dir.clone());
        if root.starts_with(&vault_root) {
            bail!("choose a folder outside the vault");
        }
        let mut found = Vec::new();
        let mut dirs = Vec::new();
        let mut report = ImportReport { imported: 0, folders: 0, skipped: 0 };
        collect_md(&root, &root, &mut found, &mut report.skipped)?;
        collect_dirs(&root, &root, &mut dirs)?;

        let mut existing: HashSet<String> = self.entries().values().cloned().collect();
        let mut known_dirs = self.dirs();
        for dir in dirs {
            if !safe_path(&dir) || existing.contains(&dir) {
                report.skipped += 1;
                continue;
            }
            if known_dirs.contains(&dir) {
                continue;
            }
            self.add_dir_with(&dir)?;
            known_dirs.insert(dir);
            report.folders += 1;
        }
        for (rel, p) in found {
            if existing.contains(&rel) || !safe_path(&rel) {
                report.skipped += 1;
                continue;
            }
            match std::fs::read_to_string(&p) {
                Ok(text) => {
                    self.add_file_with(&rel, &text)?;
                    existing.insert(rel);
                    report.imported += 1;
                }
                Err(_) => report.skipped += 1,
            }
        }
        let calendar = match std::fs::read_to_string(root.join(CALENDAR_FILE)) {
            Ok(json) => self.merge_calendar(&json)?,
            Err(_) => 0,
        };
        if report.imported > 0 || report.folders > 0 || calendar > 0 {
            self.flush()?;
        }
        Ok(report)
    }

    pub fn dirs(&mut self) -> std::collections::BTreeSet<String> {
        let d = self.doc(MANIFEST);
        let m = d.get_or_insert_map("dirs");
        let txn = d.transact();
        m.keys(&txn).map(|k| k.to_string()).collect()
    }

    fn dirs_set(&mut self, path: &str, on: bool) -> Result<()> {
        let d = self.doc(MANIFEST);
        let m = d.get_or_insert_map("dirs");
        {
            let mut txn = d.transact_mut();
            if on {
                m.insert(&mut txn, path.to_string(), true);
            } else {
                m.remove(&mut txn, path);
            }
        }
        self.save_doc(MANIFEST)
    }

    fn add_dir_with(&mut self, path: &str) -> Result<()> {
        if !safe_path(path) || path.ends_with(".md") {
            bail!("invalid folder name");
        }
        self.dirs_set(path, true)
    }

    pub fn create_dir(&mut self, path: &str) -> Result<()> {
        if self.entries().values().any(|p| p == path) {
            bail!("{path} is a note");
        }
        self.add_dir_with(path)?;
        self.write_disk()
    }

    /// Move a folder (and everything below it) to a new path.
    pub fn rename_dir(&mut self, from: &str, to: &str) -> Result<()> {
        if !safe_path(from) || !safe_path(to) || to == from || to.starts_with(&format!("{from}/")) {
            bail!("invalid folder move");
        }
        let (fp, tp) = (format!("{from}/"), format!("{to}/"));
        let entries = self.entries();
        let moved: Vec<(String, String)> = entries.iter().filter(|(_, p)| p.starts_with(&fp)).map(|(i, p)| (i.clone(), format!("{tp}{}", &p[fp.len()..]))).collect();
        if entries.values().any(|p| p == to || p.starts_with(&tp)) || moved.iter().any(|(_, np)| entries.values().any(|p| p == np)) {
            bail!("{to} already exists");
        }
        let dirs = self.dirs();
        for d in dirs.iter().filter(|d| *d == from || d.starts_with(&fp)) {
            self.dirs_set(d, false)?;
            self.dirs_set(&format!("{to}{}", &d[from.len()..]), true)?;
        }
        for (id, np) in moved {
            self.manifest_set(&id, Some(&np))?;
        }
        self.write_disk()
    }

    pub fn delete_dir(&mut self, path: &str) -> Result<()> {
        let fp = format!("{path}/");
        let doomed: Vec<String> = self.entries().into_iter().filter(|(_, p)| p.starts_with(&fp)).map(|(id, _)| id).collect();
        for id in &doomed {
            self.push_trash(id);
        }
        for id in doomed {
            self.manifest_set(&id, None)?;
        }
        for d in self.dirs() {
            if d == path || d.starts_with(&fp) {
                self.dirs_set(&d, false)?;
            }
        }
        self.write_disk()
    }

    /// Notes whose text or path contain every whitespace-separated term, best first:
    /// (id, path, up to 3 matching lines as (1-based line, snippet), total matching lines).
    /// Notes whose [[links]] point at `target` (a vault path), with up to three linking lines each.
    /// Links resolve like the app follows them: by file name or full path, ignoring case, #section and |alias.
    /// shortcut: links inside code blocks count too; skip fenced code if that ever shows false hits.
    pub fn backlinks(&mut self, target: &str) -> Vec<(String, String, Vec<(usize, String)>)> {
        let full = target.to_lowercase();
        let base = full.rsplit('/').next().unwrap_or(&full).trim_end_matches(".md").to_string();
        let links_here = |line: &str| {
            line.split("[[").skip(1).filter_map(|rest| rest.split_once("]]")).any(|(inner, _)| {
                let note = inner.split('|').next().unwrap_or("").split('#').next().unwrap_or("").trim().to_lowercase();
                !note.is_empty() && (note == base || format!("{note}.md") == full)
            })
        };
        let mut out = vec![];
        for (id, path) in self.entries() {
            if path.to_lowercase() == full {
                continue;
            }
            let lines: Vec<(usize, String)> = self.text(&id).lines().enumerate().filter(|(_, l)| links_here(l)).map(|(i, l)| (i + 1, l.trim().chars().take(160).collect())).take(3).collect();
            if !lines.is_empty() {
                out.push((id, path, lines));
            }
        }
        out
    }

    pub fn search(&mut self, q: &str) -> Vec<(String, String, Vec<(usize, String)>, usize)> {
        let terms: Vec<String> = q.to_lowercase().split_whitespace().map(String::from).collect();
        if terms.is_empty() {
            return vec![];
        }
        let mut out = vec![];
        for (id, path) in self.entries() {
            let text = self.text(&id).to_lowercase();
            let lpath = path.to_lowercase();
            if !terms.iter().all(|t| text.contains(t) || lpath.contains(t)) {
                continue;
            }
            let src = self.text(&id);
            let mut lines = vec![];
            let mut count = 0;
            for (i, line) in src.lines().enumerate() {
                let low = line.to_lowercase();
                let Some(at) = terms.iter().filter_map(|t| low.find(t.as_str())).min() else { continue };
                count += 1;
                if lines.len() < 3 {
                    let col = low[..at].chars().count();
                    let start = col.saturating_sub(40);
                    let chars: Vec<char> = line.chars().collect();
                    let end = (start + 120).min(chars.len());
                    let mut snip: String = chars[start.min(chars.len())..end].iter().collect();
                    if start > 0 { snip.insert(0, '…'); }
                    if end < chars.len() { snip.push('…'); }
                    lines.push((i + 1, snip));
                }
            }
            out.push((id, path, lines, count));
        }
        let first = terms[0].clone();
        out.sort_by_key(|(_, path, _, count)| (!path.to_lowercase().contains(&first), std::cmp::Reverse(*count)));
        out
    }

    #[cfg(test)]
    fn set_text_for_test(&mut self, id: &str, s: &str) {
        let d = self.doc(id);
        set_text(&d, s);
        self.dirty.insert(id.to_string());
    }

    /// What a file holds on disk: a note's text, or a whiteboard in Obsidian's .canvas JSON shape
    /// (nodes and edges as lists with ids; a note card is a "file" node with the note's path).
    pub fn content(&mut self, id: &str, path: &str) -> String {
        if !is_canvas(path) {
            return self.text(id);
        }
        let notes = self.entries();
        let d = self.doc(id);
        let (nodes, edges) = (d.get_or_insert_map("nodes"), d.get_or_insert_map("edges"));
        let txn = d.transact();
        let list = |all: Any, rename: &dyn Fn(&mut HashMap<String, Any>)| -> Any {
            let Any::Map(all) = all else { return Any::Array(Vec::new().into()) };
            let mut ids: Vec<&String> = all.keys().collect();
            ids.sort();
            ids.into_iter().filter_map(|k| match &all[k] {
                Any::Map(f) => {
                    let mut f = f.as_ref().clone();
                    f.insert("id".into(), Any::from(k.as_str()));
                    rename(&mut f);
                    Some(Any::from(f))
                }
                _ => None,
            }).collect::<Vec<_>>().into()
        };
        let node = |f: &mut HashMap<String, Any>| {
            if matches!(f.get("type"), Some(Any::String(t)) if &**t == "note") {
                let path = match f.remove("noteId") { Some(Any::String(n)) => notes.get(&*n).cloned().unwrap_or_default(), _ => String::new() };
                f.insert("type".into(), Any::from("file"));
                f.insert("file".into(), Any::from(path));
            }
        };
        let edge = |f: &mut HashMap<String, Any>| {
            for (ours, theirs) in [("from", "fromNode"), ("to", "toNode")] {
                if let Some(v) = f.remove(ours) {
                    f.insert(theirs.into(), v);
                }
            }
        };
        let board: HashMap<String, Any> = [("nodes".to_string(), list(nodes.to_json(&txn), &node)), ("edges".to_string(), list(edges.to_json(&txn), &edge))].into_iter().collect();
        let mut out = String::new();
        sorted_json(&Any::from(board), &mut out);
        out
    }

    /// Put a whiteboard back from its .canvas JSON (a trashed board being restored).
    fn set_board(&mut self, id: &str, json: &str) -> Result<()> {
        let Any::Map(top) = Any::from_json(json)? else { bail!("not a whiteboard") };
        let by_path: HashMap<String, String> = self.entries().into_iter().map(|(i, p)| (p, i)).collect();
        let d = self.doc(id);
        let maps = [("nodes", d.get_or_insert_map("nodes")), ("edges", d.get_or_insert_map("edges"))];
        let mut txn = d.transact_mut();
        for (key, m) in maps {
            let Some(Any::Array(items)) = top.get(key) else { continue };
            for item in items.iter() {
                let Any::Map(f) = item else { continue };
                let mut f = f.as_ref().clone();
                let Some(Any::String(k)) = f.remove("id") else { continue };
                for (theirs, ours) in [("fromNode", "from"), ("toNode", "to")] {
                    if let Some(v) = f.remove(theirs) {
                        f.insert(ours.into(), v);
                    }
                }
                // a file node pointing at a note is a note card again
                if let Some(Any::String(p)) = f.get("file") {
                    if let Some(note) = by_path.get(&**p).cloned() {
                        f.remove("file");
                        f.insert("type".into(), Any::from("note"));
                        f.insert("noteId".into(), Any::from(note));
                    }
                }
                m.insert(&mut txn, &*k, f.into_iter().collect::<MapPrelim>());
            }
        }
        drop(txn);
        self.dirty.insert(id.to_string());
        Ok(())
    }

    pub fn text(&mut self, id: &str) -> String {
        let d = self.doc(id);
        let t = d.get_or_insert_text("t");
        let s = t.get_string(&d.transact());
        s
    }

    /// Bytes of an attachment; empty until its doc has arrived.
    pub fn blob(&mut self, id: &str) -> Vec<u8> {
        let d = self.doc(id);
        let m = d.get_or_insert_map("b");
        let txn = d.transact();
        match m.get(&txn, "data") {
            Some(Out::Any(Any::Buffer(b))) => b.to_vec(),
            _ => vec![],
        }
    }

    /// Whether a doc holds image bytes rather than note text; known before its manifest entry arrives.
    pub fn is_blob(&mut self, id: &str) -> bool {
        let d = self.doc(id);
        let m = d.get_or_insert_map("b");
        let has = m.contains_key(&d.transact(), "data");
        has
    }

    fn set_blob(&mut self, id: &str, bytes: &[u8]) -> Result<()> {
        let d = self.doc(id);
        let m = d.get_or_insert_map("b");
        m.insert(&mut d.transact_mut(), "data", Any::Buffer(bytes.into()));
        self.save_doc(id)
    }

    /// Add image bytes to the vault as `path` (renamed if taken). Returns the path used.
    pub fn add_attachment(&mut self, path: &str, bytes: &[u8]) -> Result<String> {
        if !safe_path(path) || !is_image(path) || bytes.len() as u64 > ATTACHMENT_LIMIT {
            bail!("not an image path, or larger than 8 MB");
        }
        let taken = |v: &mut Self, p: &str| v.attachments().values().any(|x| x == p) || v.dir.join(p).exists();
        let (stem, ext) = path.rsplit_once('.').unwrap();
        let mut path = path.to_string();
        for n in 2.. {
            if !taken(self, &path) {
                break;
            }
            path = format!("{stem}-{n}.{ext}");
        }
        let id = rand_hex(8);
        self.set_blob(&id, bytes)?;
        self.manifest_set(&id, Some(&path))?;
        self.write_disk()?;
        Ok(path)
    }

    /// Notes: id -> path.
    pub fn entries(&mut self) -> BTreeMap<String, String> {
        self.manifest_map("files")
    }

    /// Images: id -> path. Kept apart from notes so search, the tree and export of notes never see bytes.
    pub fn attachments(&mut self) -> BTreeMap<String, String> {
        self.manifest_map("atts")
    }

    fn manifest_map(&mut self, name: &str) -> BTreeMap<String, String> {
        let d = self.doc(MANIFEST);
        let m = d.get_or_insert_map(name);
        let txn = d.transact();
        m.iter(&txn)
            .filter_map(|(k, v)| match v {
                Out::Any(Any::String(s)) => Some((k.to_string(), s.to_string())),
                _ => None,
            })
            .collect()
    }

    fn manifest_set(&mut self, id: &str, path: Option<&str>) -> Result<()> {
        let d = self.doc(MANIFEST);
        let (files, atts) = (d.get_or_insert_map("files"), d.get_or_insert_map("atts"));
        {
            let mut txn = d.transact_mut();
            match path {
                Some(p) => {
                    let m = if is_image(p) { &atts } else { &files };
                    m.insert(&mut txn, id.to_string(), p.to_string());
                }
                None => {
                    files.remove(&mut txn, id);
                    atts.remove(&mut txn, id);
                }
            }
        }
        self.save_doc(MANIFEST)
    }

    /// Fold on-disk edits into the CRDTs. Returns the paths that changed.
    pub fn scan_disk(&mut self) -> Result<Vec<String>> {
        self.locked(|v| {
            v.reload(None)?;
            v.scan_disk_locked()
        })
    }

    fn scan_disk_locked(&mut self) -> Result<Vec<String>> {
        self.flush()?;
        let (mut disk, mut imgs) = (BTreeMap::new(), HashSet::new());
        walk(&self.dir, &self.dir, &mut disk, &mut imgs)?;
        let entries = self.entries();
        let atts = self.attachments();
        let mut by_path: HashMap<String, String> = entries.iter().map(|(i, p)| (p.clone(), i.clone())).collect();
        let mut changed = vec![];
        let gone: Vec<(String, String)> = self.meta.synced.clone().into_iter()
            .filter(|(id, path)| (entries.get(id) == Some(path) && !disk.contains_key(path)) || (atts.get(id) == Some(path) && !imgs.contains(path)))
            .collect();
        // a note that vanished while a new file with the same text appeared was moved, not deleted
        let mut fresh: HashMap<&str, String> = disk.iter().filter(|(p, _)| !by_path.contains_key(*p) && safe_path(p)).map(|(p, t)| (t.as_str(), p.clone())).collect();
        let mut gone_left = vec![];
        for (id, path) in gone {
            let to = if is_image(&path) { None } else { let c = self.content(&id, &path); fresh.remove(c.as_str()) };
            match to {
                Some(to) => {
                    self.manifest_set(&id, Some(&to))?;
                    by_path.remove(&path);
                    by_path.insert(to.clone(), id.clone());
                    self.meta.synced.insert(id, to.clone());
                    changed.push(to);
                }
                None => gone_left.push((id, path)),
            }
        }
        let gone = gone_left;
        let notes_gone = gone.iter().filter(|(_, p)| !is_image(p)).count();
        if notes_gone >= MASS_DELETE && notes_gone * 2 > entries.len() {
            // most of the vault vanished from disk at once: a wiped or half-synced folder, not deletions
            // to send to every device; write the notes back instead
            eprintln!("{notes_gone} of {} notes are missing from {}; putting them back", entries.len(), self.dir.display());
            self.write_disk_locked()?;
        } else {
            for (id, path) in gone {
                if !is_image(&path) {
                    self.trash_note(&id, &path);
                }
                self.manifest_set(&id, None)?;
                by_path.remove(&path);
                self.meta.synced.remove(&id);
                changed.push(path);
            }
        }
        for (path, content) in disk {
            // shortcut: a whiteboard's file is a read-only mirror; edits to it on disk, or .canvas files
            // made outside Rhodon, are not read in. Parse the JSON with set_board if that is ever wanted
            if !safe_path(&path) || is_canvas(&path) {
                continue;
            }
            let id = match by_path.get(&path) {
                Some(id) => id.clone(),
                None => {
                    let id = rand_hex(8);
                    self.manifest_set(&id, Some(&path))?;
                    self.meta.synced.insert(id.clone(), path.clone());
                    by_path.insert(path.clone(), id.clone());
                    changed.push(path.clone());
                    id
                }
            };
            if self.text(&id) != content {
                set_text(&self.doc(&id), &content);
                self.save_doc(&id)?;
                if !changed.contains(&path) {
                    changed.push(path);
                }
            }
        }
        // shortcut: an image already in the vault never changes; editing one in place on disk does not sync,
        // compare size and mtime against meta if people start editing images inside the vault
        let known: HashSet<String> = atts.into_values().collect();
        for path in imgs {
            if !safe_path(&path) || known.contains(&path) {
                continue;
            }
            let Ok(bytes) = std::fs::read(self.dir.join(&path)) else { continue };
            if bytes.len() as u64 > ATTACHMENT_LIMIT {
                continue;
            }
            let id = rand_hex(8);
            self.set_blob(&id, &bytes)?;
            self.manifest_set(&id, Some(&path))?;
            self.meta.synced.insert(id, path.clone());
            changed.push(path);
        }
        self.save_meta()?;
        Ok(changed)
    }

    /// Materialize the manifest + docs as files. Call after applying remote updates, never before scan_disk.
    pub fn write_disk(&mut self) -> Result<()> {
        self.locked(|v| {
            v.reload(None)?;
            v.write_disk_locked()
        })
    }

    fn write_disk_locked(&mut self) -> Result<()> {
        let mut entries = self.entries();
        entries.extend(self.attachments());
        let dirs = self.dirs();
        for d in dirs.iter().filter(|d| safe_path(d)) {
            std::fs::create_dir_all(self.dir.join(d))?;
        }
        let mut first: HashMap<String, String> = HashMap::new();
        for (id, p) in &entries {
            first.entry(p.clone()).or_insert(id.clone());
        }
        let losers: Vec<_> = entries.iter().filter(|(id, p)| first[*p] != **id).map(|(i, p)| (i.clone(), p.clone())).collect();
        for (id, p) in losers {
            let np = conflict_name(&p, &id);
            self.manifest_set(&id, Some(&np))?;
            entries.insert(id, np);
        }
        // moves first, so a note never overwrites a file that still belongs to another note
        for (id, path) in &entries {
            if let Some(old) = self.meta.synced.get(id) {
                if safe_path(path) && old != path && safe_path(old) && self.dir.join(old).exists() && !self.dir.join(path).exists() {
                    std::fs::create_dir_all(self.dir.join(path).parent().unwrap())?;
                    std::fs::rename(self.dir.join(old), self.dir.join(path))?;
                    prune_empty(&self.dir, old, &dirs);
                }
            }
        }
        for (id, path) in &entries {
            if !safe_path(path) {
                continue;
            }
            let full = self.dir.join(path);
            if is_image(path) {
                if self.meta.synced.get(id) == Some(path) && full.exists() {
                    continue;
                }
                let bytes = self.blob(id);
                // the manifest can arrive before the image itself
                if bytes.is_empty() {
                    continue;
                }
                write_atomic(&full, &bytes)?;
            } else {
                let text = self.content(id, path);
                if std::fs::read_to_string(&full).ok().as_deref() != Some(text.as_str()) {
                    write_atomic(&full, text.as_bytes())?;
                }
            }
            self.meta.synced.insert(id.clone(), path.clone());
        }
        for (id, path) in self.meta.synced.clone() {
            if !entries.contains_key(&id) {
                if safe_path(&path) {
                    if !is_image(&path) {
                        self.trash_note(&id, &path);
                    }
                    let _ = std::fs::remove_file(self.dir.join(&path));
                    prune_empty(&self.dir, &path, &dirs);
                }
                self.meta.synced.remove(&id);
            }
        }
        self.save_meta()
    }

    pub fn pending(&mut self) -> Result<Vec<Pending>> {
        let mut out = vec![];
        for id in self.doc_ids() {
            let doc = self.doc(&id);
            let txn = doc.transact();
            let snap = txn.snapshot();
            if snap.state_map.is_empty() {
                continue;
            }
            let sv_hex = hex::encode(snap.encode_v1());
            let base = match self.meta.pushed.get(&id) {
                Some(h) if *h == sv_hex => continue,
                Some(h) => Snapshot::decode_v1(&hex::decode(h)?)?.state_map,
                None => StateVector::default(),
            };
            out.push(Pending { diff: txn.encode_diff_v1(&base), doc: id, sv_hex });
        }
        Ok(out)
    }

    pub fn mark_pushed(&mut self, doc: &str, sv_hex: String) -> Result<()> {
        self.meta.pushed.insert(doc.to_string(), sv_hex);
        self.save_meta()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::Text;

    #[test]
    fn ui_edits_stay_pending_until_pushed() {
        let dir = std::env::temp_dir().join(format!("rhodon-ui-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        let id = v.create_file("a.md").unwrap();
        for p in v.pending().unwrap() {
            v.mark_pushed(&p.doc, p.sv_hex).unwrap();
        }
        let editor = Doc::new();
        let t = editor.get_or_insert_text("t");
        let before = editor.transact().state_vector();
        t.insert(&mut editor.transact_mut(), 0, "hi");
        let u = editor.transact().encode_diff_v1(&before);
        v.apply_ui(&id, &u).unwrap();
        assert!(v.pending().unwrap().iter().any(|p| p.doc == id));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backlinks_follow_names_paths_sections_and_aliases() {
        let dir = std::env::temp_dir().join(format!("rhodon-backlinks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        let target = v.create_file("garden/Plan").unwrap();
        v.set_text_for_test(&target, "links to [[plan]] itself");
        for (name, text) in [("a", "see [[Plan]]"), ("b", "x\n[[garden/plan#Beds|the beds]] here"), ("c", "[[planet]] and [[other]]"), ("d", "no links")] {
            let id = v.create_file(name).unwrap();
            v.set_text_for_test(&id, text);
        }
        let mut hits: Vec<(String, Vec<(usize, String)>)> = v.backlinks("garden/Plan.md").into_iter().map(|(_, p, l)| (p, l)).collect();
        hits.sort();
        assert_eq!(hits, vec![("a.md".into(), vec![(1, "see [[Plan]]".into())]), ("b.md".into(), vec![(2, "[[garden/plan#Beds|the beds]] here".into())])]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn trash_restores_deleted_notes() {
        let dir = std::env::temp_dir().join(format!("rhodon-trash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        let id = v.create_file("a").unwrap();
        v.set_text_for_test(&id, "hello");
        v.create_dir("f").unwrap();
        let nested = v.create_file("f/b").unwrap();
        v.set_text_for_test(&nested, "nested");
        v.flush().unwrap();

        v.delete_file(&id).unwrap();
        assert!(!dir.join("a.md").exists(), "note is gone from disk");
        let trash = v.list_trash();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].path, "a.md");

        let restored = v.restore_trash(&trash[0].key).unwrap();
        assert_ne!(restored, id, "restore creates a new id");
        assert_eq!(v.text(&restored), "hello");
        assert_eq!(v.entries().get(&restored).map(String::as_str), Some("a.md"));
        assert!(v.list_trash().is_empty(), "entry is consumed");

        v.delete_file(&restored).unwrap();
        let trash = v.list_trash();
        v.create_file("a").unwrap(); // occupy the old path again
        let again = v.restore_trash(&trash[0].key).unwrap();
        let path = v.entries().get(&again).cloned().unwrap();
        assert_ne!(path, "a.md", "restore next to the existing note");

        v.delete_dir("f").unwrap();
        assert!(v.list_trash().iter().any(|t| t.path == "f/b.md"), "folder deletes go to trash");
        v.empty_trash().unwrap();
        assert!(v.list_trash().is_empty());
        assert!(!v.trash_dir().join("missing.json").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn export_and_import_markdown() {
        let base = std::env::temp_dir().join(format!("rhodon-io-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (va, out, src) = (base.join("va"), base.join("out"), base.join("src"));
        let mut v = Vault::create(&va, None, None).unwrap();
        let id = v.create_file("notes/one").unwrap();
        v.set_text_for_test(&id, "# one\n");
        v.flush().unwrap();

        let exported = v.export_markdown(&out).unwrap();
        assert_eq!(exported.notes, 1);
        assert_eq!(std::fs::read_to_string(out.join("notes/one.md")).unwrap(), "# one\n");
        assert!(v.export_markdown(&va.join("copy")).is_err(), "refuses to export into the vault");

        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("sub/two.md"), "two").unwrap();
        std::fs::create_dir_all(src.join("notes")).unwrap();
        std::fs::write(src.join("notes/one.md"), "already there").unwrap();
        std::fs::write(src.join(".hidden.md"), "hidden").unwrap();
        std::fs::write(src.join("skip.txt"), "text").unwrap();

        let report = v.import_markdown(&src).unwrap();
        assert_eq!(report.imported, 1, "only sub/two.md is new");
        assert_eq!(report.skipped, 1, "the existing path is skipped");
        let entries = v.entries();
        let two = entries.iter().find(|(_, p)| *p == "sub/two.md").expect("imported note").0.clone();
        assert_eq!(v.text(&two), "two");
        assert!(!entries.values().any(|p| p == ".hidden.md"));
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn export_and_import_keep_empty_folders() {
        let base = std::env::temp_dir().join(format!("rhodon-folders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (v1, v2, out) = (base.join("v1"), base.join("v2"), base.join("out"));
        let mut a = Vault::create(&v1, None, None).unwrap();
        a.create_dir("empty/nested").unwrap();
        a.create_dir("notes").unwrap();
        let id = a.create_file("notes/one").unwrap();
        a.set_text_for_test(&id, "one");
        a.flush().unwrap();

        let report = a.export_markdown(&out).unwrap();
        assert_eq!(report.notes, 1);
        assert_eq!(report.folders, 2);
        assert!(out.join("empty/nested").is_dir(), "empty folder is exported");
        assert!(out.join("notes/one.md").is_file());

        let mut b = Vault::create(&v2, None, None).unwrap();
        let report = b.import_markdown(&out).unwrap();
        assert_eq!(report.imported, 1);
        assert_eq!(report.folders, 3, "empty, empty/nested and notes");
        let dirs = b.dirs();
        assert!(dirs.contains("empty"), "intermediate folder is recreated");
        assert!(dirs.contains("empty/nested"), "empty folder is imported");
        assert!(dirs.contains("notes"));
        let entries = b.entries();
        let one = entries.values().find(|p| *p == "notes/one.md").expect("note imported");
        assert_eq!(v_text(&mut b, one), "one");

        let again = b.import_markdown(&out).unwrap();
        assert_eq!((again.imported, again.folders, again.skipped), (0, 0, 1), "second import is a no-op");
        std::fs::remove_dir_all(&base).ok();
    }

    fn v_text(v: &mut Vault, path: &str) -> String {
        let id = v.entries().into_iter().find(|(_, p)| p == path).expect("entry").0;
        v.text(&id)
    }

    #[test]
    fn folders_move_and_delete() {
        let dir = std::env::temp_dir().join(format!("rhodon-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        v.create_dir("a/b").unwrap();
        assert!(dir.join("a/b").is_dir());
        let id = v.create_file("a/b/n").unwrap();
        v.rename_dir("a", "c").unwrap();
        assert_eq!(v.entries()[&id], "c/b/n.md");
        assert!(dir.join("c/b/n.md").exists() && !dir.join("a").exists());
        assert!(v.rename_dir("c", "c/x").is_err());
        v.delete_dir("c").unwrap();
        assert!(v.entries().is_empty() && v.dirs().is_empty() && !dir.join("c").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deletions_from_anywhere_land_in_the_trash_once() {
        let base = std::env::temp_dir().join(format!("rhodon-deltrash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (da, db) = (base.join("a"), base.join("b"));
        let mut a = Vault::create(&da, None, None).unwrap();
        let mut b = Vault::join(&db, &a.invite().unwrap()).unwrap();
        let (x, y) = (a.create_file("x").unwrap(), a.create_file("y").unwrap());
        a.set_text_for_test(&x, "from a");
        a.set_text_for_test(&y, "kept");
        a.flush().unwrap();
        exchange(&mut a, &mut b);
        b.write_disk().unwrap();
        a.delete_file(&x).unwrap();
        assert_eq!(a.list_trash().len(), 1, "deleting in the app trashes once");
        exchange(&mut a, &mut b);
        b.write_disk().unwrap();
        assert!(!db.join("x.md").exists());
        let t = b.list_trash();
        assert_eq!((t.len(), t[0].path.as_str()), (1, "x.md"), "a note deleted on another device is in this trash too");
        let back = b.restore_trash(&t[0].key).unwrap();
        assert_eq!(b.text(&back), "from a");
        // a file deleted on disk goes to the trash as well
        std::fs::remove_file(da.join("y.md")).unwrap();
        a.scan_disk().unwrap();
        assert!(a.list_trash().iter().any(|t| t.path == "y.md"));
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn most_notes_vanishing_at_once_are_put_back() {
        let dir = std::env::temp_dir().join(format!("rhodon-mass-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        for n in ["a", "b", "c", "d"] {
            let id = v.create_file(n).unwrap();
            v.set_text_for_test(&id, n);
        }
        v.flush().unwrap();
        for n in ["a", "b", "c"] {
            std::fs::remove_file(dir.join(format!("{n}.md"))).unwrap();
        }
        v.scan_disk().unwrap();
        assert_eq!(v.entries().len(), 4, "nothing deleted");
        assert_eq!(std::fs::read_to_string(dir.join("b.md")).unwrap(), "b", "files written back");
        std::fs::remove_file(dir.join("a.md")).unwrap();
        v.scan_disk().unwrap();
        assert_eq!(v.entries().len(), 3, "one file deleted on disk is a normal deletion");
        // moving every note into a folder on disk keeps them, with their ids
        let ids: BTreeMap<String, String> = v.entries();
        std::fs::create_dir_all(dir.join("moved")).unwrap();
        for n in ["b", "c", "d"] {
            std::fs::rename(dir.join(format!("{n}.md")), dir.join(format!("moved/{n}.md"))).unwrap();
        }
        v.scan_disk().unwrap();
        let after = v.entries();
        assert_eq!(after.len(), 3, "no duplicates: {after:?}");
        assert!(ids.keys().all(|id| after.get(id).is_some_and(|p| p.starts_with("moved/"))));
        assert!(!dir.join("b.md").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn history_keeps_versions_and_restores_them() {
        let dir = std::env::temp_dir().join(format!("rhodon-history-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut v = Vault::create(&dir, None, None).unwrap();
        let id = v.create_file("n").unwrap();
        v.set_text_for_test(&id, "first");
        v.flush().unwrap();
        v.set_text_for_test(&id, "first, edited");
        v.flush().unwrap();
        assert_eq!(v.history(&id).len(), 1, "quick edits update the newest version");
        // a note edited for the first time keeps the text it had before
        let other = v.create_file("o").unwrap();
        v.set_text_for_test(&other, "original");
        v.flush().unwrap();
        std::fs::remove_dir_all(v.history_dir(&other)).unwrap();
        let ed = Doc::new();
        ed.transact_mut().apply_update(Update::decode_v1(&v.full_state(&other)).unwrap()).unwrap();
        let before = ed.transact().state_vector();
        ed.get_or_insert_text("t").insert(&mut ed.transact_mut(), 0, "new ");
        v.apply_ui(&other, &ed.transact().encode_diff_v1(&before)).unwrap();
        v.flush().unwrap();
        let first = v.history(&other).last().unwrap().ts;
        assert_eq!(v.version_text(&other, first).unwrap(), "original");
        // age that version past the interval, as if ten minutes went by
        let ts = v.history(&id)[0].ts;
        let hd = v.history_dir(&id);
        std::fs::rename(hd.join(format!("{ts}.md")), hd.join(format!("{}.md", ts - HISTORY_EVERY - 5))).unwrap();
        v.set_text_for_test(&id, "second");
        v.flush().unwrap();
        let h = v.history(&id);
        assert_eq!(h.len(), 2);
        assert_eq!(v.version_text(&id, h[1].ts).unwrap(), "first, edited");
        v.restore_version(&id, h[1].ts).unwrap();
        assert_eq!(v.text(&id), "first, edited");
        assert_eq!(std::fs::read_to_string(dir.join("n.md")).unwrap(), "first, edited");
        let texts: Vec<String> = v.history(&id).iter().map(|x| v.version_text(&id, x.ts).unwrap()).collect();
        assert!(texts.contains(&"second".to_string()), "the replaced text stays in the history: {texts:?}");
        assert!(v.version_text("../x", 1).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    fn exchange(a: &mut Vault, b: &mut Vault) {
        for id in a.doc_ids() {
            let s = a.full_state(&id);
            b.apply(&id, &s).unwrap();
        }
    }

    #[test]
    fn calendar_doc_syncs_and_merges_like_any_doc() {
        let base = std::env::temp_dir().join(format!("rhodon-cal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let mut a = Vault::create(&base.join("a"), None, None).unwrap();
        let mut b = Vault::join(&base.join("b"), &a.invite().unwrap()).unwrap();
        // each side adds an event from its editor, as the calendar view does
        let add = |v: &mut Vault, key: &str, title: &str| {
            let ui = Doc::new();
            ui.transact_mut().apply_update(Update::decode_v1(&v.full_state("calendar")).unwrap()).unwrap();
            let events = ui.get_or_insert_map("events");
            let before = ui.transact().state_vector();
            events.insert(&mut ui.transact_mut(), key, title);
            let u = ui.transact().encode_diff_v1(&before);
            v.apply_ui("calendar", &u).unwrap();
        };
        add(&mut a, "e1", "Gym");
        add(&mut b, "e2", "Dentist");
        assert!(a.pending().unwrap().iter().any(|p| p.doc == "calendar"), "a fresh calendar is pushed like a note");
        exchange(&mut a, &mut b);
        exchange(&mut b, &mut a);
        for v in [&mut a, &mut b] {
            let d = v.doc("calendar");
            let events = d.get_or_insert_map("events");
            assert_eq!(events.len(&d.transact()), 2);
            v.flush().unwrap();
        }
        assert!(a.entries().is_empty(), "the calendar is not a note");
        // export and daily backups carry it as calendar.json, and import merges it back
        a.export_markdown(&base.join("out")).unwrap();
        let mut c = Vault::create(&base.join("c"), None, None).unwrap();
        add(&mut c, "e3", "Exam");
        c.import_markdown(&base.join("out")).unwrap();
        let d = c.doc("calendar");
        assert_eq!(d.get_or_insert_map("events").len(&d.transact()), 3);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn whiteboards_live_in_the_tree_mirror_to_canvas_json_and_come_back_from_trash() {
        let base = std::env::temp_dir().join(format!("rhodon-canvas-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (da, db) = (base.join("a"), base.join("b"));
        let mut a = Vault::create(&da, None, None).unwrap();
        let mut b = Vault::join(&db, &a.invite().unwrap()).unwrap();
        let note = a.create_file("Plan").unwrap();
        let board = a.create_file("ideas/Board.canvas").unwrap();
        // the board's editor adds a card for the note, a text block and an arrow between them
        let ui = Doc::new();
        let (nodes, edges) = (ui.get_or_insert_map("nodes"), ui.get_or_insert_map("edges"));
        let before = ui.transact().state_vector();
        {
            let mut t = ui.transact_mut();
            nodes.insert(&mut t, "n1", MapPrelim::from([("type", Any::from("note")), ("noteId", Any::from(note.as_str())), ("x", Any::from(0.0)), ("y", Any::from(0.0))]));
            nodes.insert(&mut t, "n2", MapPrelim::from([("type", Any::from("text")), ("text", Any::from("why")), ("x", Any::from(300.0)), ("y", Any::from(0.0))]));
            edges.insert(&mut t, "e1", MapPrelim::from([("from", Any::from("n1")), ("to", Any::from("n2"))]));
        }
        let u = ui.transact().encode_diff_v1(&before);
        a.apply_ui(&board, &u).unwrap();
        a.flush().unwrap();
        let disk = std::fs::read_to_string(da.join("ideas/Board.canvas")).unwrap();
        let json: serde_json::Value = serde_json::from_str(&disk).unwrap();
        assert_eq!(json["nodes"][0]["type"], "file", "a note card is an Obsidian file node: {disk}");
        assert_eq!(json["nodes"][0]["file"], "Plan.md");
        assert_eq!(json["nodes"][1]["text"], "why");
        assert_eq!(json["edges"][0]["fromNode"], "n1");
        a.flush().unwrap();
        assert_eq!(std::fs::read_to_string(da.join("ideas/Board.canvas")).unwrap(), disk, "stable JSON, no churn");
        // a scan keeps the board (its file is there) and never reads text into it
        a.scan_disk().unwrap();
        assert!(a.entries().contains_key(&board));
        assert!(a.history(&board).is_empty(), "boards keep no text versions");
        assert!(a.rename_file(&board, "ideas/Board.md").is_err(), "a board stays a board");
        a.rename_file(&board, "Board.canvas").unwrap();
        // syncs like a note
        exchange(&mut a, &mut b);
        b.write_disk().unwrap();
        assert_eq!(std::fs::read_to_string(db.join("Board.canvas")).unwrap(), disk);
        // trash and restore bring the nodes back, the card still pointing at the note
        a.delete_file(&board).unwrap();
        assert!(!da.join("Board.canvas").exists());
        let key = a.list_trash().into_iter().find(|t| t.path == "Board.canvas").unwrap().key;
        let back = a.restore_trash(&key).unwrap();
        assert_eq!(a.content(&back, "Board.canvas"), disk);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn images_sync_between_vaults_and_large_ones_stay_put() {
        let base = std::env::temp_dir().join(format!("rhodon-img-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (da, db) = (base.join("a"), base.join("b"));
        let mut a = Vault::create(&da, None, None).unwrap();
        let mut b = Vault::join(&db, &a.invite().unwrap()).unwrap();
        let png = b"\x89PNG\r\n\x1a\nfake".to_vec();
        std::fs::create_dir_all(da.join("pics")).unwrap();
        std::fs::write(da.join("pics/cat.png"), &png).unwrap();
        a.scan_disk().unwrap();
        assert!(a.entries().is_empty(), "images are not notes");
        // the manifest alone must not leave an empty file behind
        b.apply(MANIFEST, &a.full_state(MANIFEST)).unwrap();
        b.write_disk().unwrap();
        assert!(!db.join("pics/cat.png").exists());
        exchange(&mut a, &mut b);
        b.write_disk().unwrap();
        assert_eq!(std::fs::read(db.join("pics/cat.png")).unwrap(), png);
        assert_eq!(b.add_attachment("pics/cat.png", &png).unwrap(), "pics/cat-2.png");
        // an image grown past the limit is left alone, not treated as deleted
        std::fs::write(da.join("pics/cat.png"), vec![0u8; ATTACHMENT_LIMIT as usize + 1]).unwrap();
        a.scan_disk().unwrap();
        a.write_disk().unwrap();
        assert!(a.attachments().values().any(|p| p == "pics/cat.png"));
        assert!(da.join("pics/cat.png").exists());
        std::fs::remove_file(da.join("pics/cat.png")).unwrap();
        a.scan_disk().unwrap();
        exchange(&mut a, &mut b);
        b.write_disk().unwrap();
        assert!(!db.join("pics/cat.png").exists() && db.join("pics/cat-2.png").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn same_name_created_on_two_devices_keeps_both_notes() {
        let base = std::env::temp_dir().join(format!("rhodon-cf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (da, db) = (base.join("a"), base.join("b"));
        let mut a = Vault::create(&da, None, None).unwrap();
        let mut b = Vault::join(&db, &a.invite().unwrap()).unwrap();
        let ia = a.create_file("chat").unwrap();
        let ib = b.create_file("chat").unwrap();
        a.set_text_for_test(&ia, "from a");
        b.set_text_for_test(&ib, "from b");
        exchange(&mut a, &mut b);
        exchange(&mut b, &mut a);
        for (v, d) in [(&mut a, &da), (&mut b, &db)] {
            v.write_disk().unwrap();
            assert_eq!(std::fs::read_dir(d).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "md")).count(), 2);
            v.scan_disk().unwrap();
            v.write_disk().unwrap();
            let mut texts: Vec<String> = std::fs::read_dir(d).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "md")).map(|e| std::fs::read_to_string(e.path()).unwrap()).collect();
            texts.sort();
            assert_eq!(texts, ["from a", "from b"]);
            assert_eq!(v.entries().len(), 2);
        }
        assert_eq!(a.entries(), b.entries());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn two_processes_on_one_folder_do_not_conflict() {
        let dir = std::env::temp_dir().join(format!("rhodon-two-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut a = Vault::create(&dir, None, None).unwrap();
        let mut b = Vault::open(&dir).unwrap();
        for i in 0..4 {
            std::fs::write(dir.join(format!("n{i}.md")), format!("note {i}")).unwrap();
            let (first, second) = if i % 2 == 0 { (&mut a, &mut b) } else { (&mut b, &mut a) };
            first.scan_disk().unwrap();
            second.scan_disk().unwrap();
            first.write_disk().unwrap();
            second.write_disk().unwrap();
        }
        assert_eq!(a.entries().len(), 4);
        assert_eq!(a.entries(), b.entries());
        assert!(std::fs::read_dir(&dir).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().contains("conflict")));
        std::fs::remove_dir_all(&dir).ok();
    }
}
