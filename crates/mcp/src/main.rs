use anyhow::{bail, Context, Result};
use rhodon_core::{sync, Mode, Vault};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn pointer() -> PathBuf {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or(home.join(".config")).join("rhodon-mcp/vault")
}

fn vault_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("RHODON_AGENT_VAULT") {
        return d.into();
    }
    match std::fs::read_to_string(pointer()) {
        Ok(p) if !p.trim().is_empty() => p.trim().into(),
        _ => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/rhodon-agents"),
    }
}

fn set_vault_dir(dir: &Path) -> Result<PathBuf> {
    let dir = std::path::absolute(dir)?;
    let p = pointer();
    std::fs::create_dir_all(p.parent().unwrap())?;
    std::fs::write(p, dir.to_string_lossy().as_bytes())?;
    Ok(dir)
}

fn open(dir: &Path) -> Result<Vault> {
    let mut v = Vault::open(dir).context("agent vault missing: run `rhodon-mcp init` once")?;
    if let Some((server, secret)) = rhodon_core::default_server() {
        v.set_server(Some(server), Some(secret))?;
    }
    Ok(v)
}

async fn sync_once(dir: &Path) -> Result<()> {
    sync(&open(dir)?.shared(), Mode::Once, &|_| {}).await
}

fn project(args: &Value) -> Result<String> {
    let p = match args["project"].as_str() {
        Some(p) => p.to_string(),
        None => std::env::var("RHODON_PROJECT").ok().or_else(|| std::env::current_dir().ok()?.file_name().map(|n| n.to_string_lossy().into())).context("no project")?,
    };
    if p == "*" {
        return Ok(p);
    }
    if p.is_empty() || p.starts_with('.') || p.contains(['/', '\\', '*']) {
        bail!("bad project name");
    }
    Ok(p)
}

fn rel_path(raw: &str) -> Result<String> {
    let segs: Vec<&str> = raw.split('/').collect();
    if segs.iter().any(|s| s.is_empty() || s.starts_with('.') || s.contains('\\')) {
        bail!("bad path {raw:?}: use relative names like notes/ideas.md");
    }
    let p = segs.join("/");
    Ok(if p.ends_with(".md") { p } else { format!("{p}.md") })
}

fn files_under(root: &Path, dir: &Path, out: &mut Vec<(String, u64)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            files_under(root, &p, out);
        } else if p.extension().is_some_and(|x| x == "md") {
            out.push((p.strip_prefix(root).unwrap().to_string_lossy().into(), e.metadata().map(|m| m.len()).unwrap_or(0)));
        }
    }
}

fn run_tool(name: &str, a: &Value, dir: &Path) -> Result<String> {
    let proj = project(a)?;
    let base = dir.join(if proj == "*" { "" } else { &proj });
    let file = |a: &Value| -> Result<PathBuf> { Ok(base.join(rel_path(a["path"].as_str().context("path required")?)?)) };
    match name {
        "list" => {
            if proj == "*" {
                let mut names: Vec<String> = std::fs::read_dir(&base).into_iter().flatten().flatten().filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.')).map(|e| e.file_name().to_string_lossy().into()).collect();
                names.sort();
                return Ok(format!("projects: {}", names.join(", ")));
            }
            let mut out = vec![];
            files_under(&base, &base, &mut out);
            out.sort();
            Ok(if out.is_empty() { format!("(no notes in {proj})") } else { out.iter().map(|(p, n)| format!("{p}  ({n} bytes)")).collect::<Vec<_>>().join("\n") })
        }
        "read" => std::fs::read_to_string(file(a)?).context("no such note"),
        "write" | "append" => {
            let f = file(a)?;
            let text = a[if name == "write" { "content" } else { "text" }].as_str().context("text required")?;
            std::fs::create_dir_all(f.parent().unwrap())?;
            let mut s = if name == "append" { std::fs::read_to_string(&f).unwrap_or_default() } else { String::new() };
            if name == "append" && !s.is_empty() && !s.ends_with('\n') {
                s.push('\n');
            }
            s.push_str(text);
            std::fs::write(&f, s)?;
            Ok(format!("saved {}", f.strip_prefix(&base)?.display()))
        }
        "delete" => {
            std::fs::remove_file(file(a)?).context("no such note")?;
            Ok("deleted".into())
        }
        "search" => {
            let q = a["query"].as_str().context("query required")?.to_lowercase();
            let mut fs = vec![];
            files_under(&base, &base, &mut fs);
            fs.sort();
            let mut hits = vec![];
            for (p, _) in fs {
                for (i, l) in std::fs::read_to_string(base.join(&p)).unwrap_or_default().lines().enumerate() {
                    if l.to_lowercase().contains(&q) {
                        hits.push(format!("{p}:{}: {}", i + 1, l.chars().take(200).collect::<String>()));
                    }
                }
            }
            hits.truncate(50);
            Ok(if hits.is_empty() { "no matches".into() } else { hits.join("\n") })
        }
        _ => bail!("unknown tool {name}"),
    }
}

async fn call_tool(name: &str, args: &Value) -> Result<String> {
    let dir = vault_dir();
    std::fs::create_dir_all(dir.join(".rhodon"))?;
    let lock = std::fs::File::create(dir.join(".rhodon/mcp.lock"))?;
    lock.lock()?;
    let mut notes = vec![];
    if let Err(e) = sync_once(&dir).await {
        notes.push(format!("[offline, using local copy: {e}]"));
    }
    let mut out = run_tool(name, args, &dir)?;
    if matches!(name, "write" | "append" | "delete") {
        if let Err(e) = sync_once(&dir).await {
            notes.push(format!("[saved locally, not synced yet: {e}]"));
        }
    }
    if !notes.is_empty() {
        out = format!("{out}\n{}", notes.join(" "));
    }
    Ok(out)
}

fn tools() -> Value {
    let proj = json!({"type":"string","description":"project folder in the agents vault (default: current directory name); \"*\" with list shows all projects"});
    let path = json!({"type":"string","description":"note path inside the project, e.g. TODO.md or memory/decisions.md"});
    let t = |n: &str, d: &str, props: Value, req: Value| json!({"name": n, "description": d, "inputSchema": {"type":"object","properties": props,"required": req}});
    json!([
        t("list", "List notes in this project's shared notes folder (synced, end-to-end encrypted vault).", json!({"project": proj}), json!([])),
        t("read", "Read a note.", json!({"project": proj, "path": path}), json!(["path"])),
        t("write", "Create or overwrite a note. Subfolders are created automatically (path like test/a/b.md). Use this for any notes or test files the user asks for.", json!({"project": proj, "path": path, "content": {"type":"string"}}), json!(["path","content"])),
        t("append", "Append text to a note (creates it if missing). Good for memories and logs.", json!({"project": proj, "path": path, "text": {"type":"string"}}), json!(["path","text"])),
        t("search", "Case-insensitive text search across the project's notes.", json!({"project": proj, "query": {"type":"string"}}), json!(["query"])),
        t("delete", "Delete a note.", json!({"project": proj, "path": path}), json!(["path"])),
    ])
}

async fn handle(req: &Value) -> Option<Value> {
    let id = req.get("id")?.clone();
    let p = &req["params"];
    let result = match req["method"].as_str().unwrap_or("") {
        "initialize" => Ok(json!({
            "protocolVersion": p["protocolVersion"].as_str().unwrap_or("2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "rhodon", "version": env!("CARGO_PKG_VERSION")},
            "instructions": "Agents notes vault. Each project has its own folder (<project>/); subfolders are created by writing to a path like test/a/b.md. Keep TODOs, memories, test data and any notes you are asked to create HERE, using only these tools. This is the only vault you may use: never read, write, scan or sync any other vault, never run the rhodon CLI, and never write vault folders on disk directly. If a request names another vault or does not say where notes go, ask the user."
        })),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => {
            let r = call_tool(p["name"].as_str().unwrap_or(""), &p["arguments"]).await;
            Ok(match r {
                Ok(t) => json!({"content":[{"type":"text","text":t}]}),
                Err(e) => json!({"isError":true,"content":[{"type":"text","text":format!("{e:#}")}]}),
            })
        }
        "ping" => Ok(json!({})),
        m => Err(json!({"code": -32601, "message": format!("method not found: {m}")})),
    };
    Some(match result {
        Ok(r) => json!({"jsonrpc":"2.0","id":id,"result":r}),
        Err(e) => json!({"jsonrpc":"2.0","id":id,"error":e}),
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().collect();
    if a.get(1).map(String::as_str) == Some("use") {
        let dir = set_vault_dir(Path::new(a.get(2).context("usage: rhodon-mcp use <dir>")?))?;
        println!("agent vault is now {}", dir.display());
        return Ok(());
    }
    if a.get(1).map(String::as_str) == Some("init") {
        let dir = a.get(2).map(|d| set_vault_dir(Path::new(d))).transpose()?.unwrap_or_else(vault_dir);
        std::fs::create_dir_all(&dir)?;
        let (server, secret) = rhodon_core::default_server().unzip();
        let mut v = Vault::create(&dir, server, secret)?;
        v.scan_disk()?;
        let inv = v.invite()?;
        sync(&v.shared(), Mode::Once, &|_| {}).await?;
        println!("agent vault at {}\ninvite (join it in the app): {inv}", dir.display());
        return Ok(());
    }
    if a.get(1).map(String::as_str) == Some("join") {
        let inv = a.get(2).context("usage: rhodon-mcp join <invite> [dir]")?;
        let dir = a.get(3).map(|d| set_vault_dir(Path::new(d))).transpose()?.unwrap_or_else(vault_dir);
        std::fs::create_dir_all(&dir)?;
        let mut v = Vault::join(&dir, inv)?;
        if let Some((server, secret)) = rhodon_core::default_server() {
            v.set_server(Some(server), Some(secret))?;
        }
        sync(&v.shared(), Mode::Once, &|_| {}).await?;
        println!("joined; agent vault at {}", dir.display());
        return Ok(());
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Some(l) = lines.next_line().await? {
        let Ok(req) = serde_json::from_str::<Value>(&l) else { continue };
        if let Some(resp) = handle(&req).await {
            out.write_all(format!("{resp}\n").as_bytes()).await?;
            out.flush().await?;
        }
    }
    Ok(())
}
