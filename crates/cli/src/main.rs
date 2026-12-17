use anyhow::{bail, Result};
use rhodon_core::{sync, Mode, Vault};
use std::path::PathBuf;

const USAGE: &str = "rhodon <command>
  init <dir> [--server wss://host] [--server-secret S]   create a vault (server optional: works fully offline)
  Every command uses the built-in server; override with RHODON_SERVER (and RHODON_SERVER_SECRET).
  invite <dir>                           print the invite for a 2nd person/device (contains the vault key!)
  join <dir> <invite>                    join an existing vault into <dir>
  scan <dir>                             fold on-disk edits into the vault and push them
  sync <dir> [--once]                    live sync (default) or one-shot push/pull
  export <dir> <dest>                    write every note as markdown into <dest>
  import <dir> <src>                     add every .md under <src> as a note
  compact <dir>                          replace the server's update history with one snapshot per doc
  status <dir>                           show vault, files and sync state";

#[tokio::main]
async fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let dir = || a.get(1).map(PathBuf::from).ok_or_else(|| anyhow::anyhow!("missing <dir>\n{USAGE}"));
    let log = |s: &str| println!("{s}");
    match a.first().map(String::as_str) {
        Some("init") => {
            let server = a.iter().position(|x| x == "--server").and_then(|i| a.get(i + 1)).cloned();
            let secret = a.iter().position(|x| x == "--server-secret").and_then(|i| a.get(i + 1)).cloned();
            let mut v = Vault::create(&dir()?, server, secret)?;
            v.scan_disk()?;
            println!("vault {} created", v.meta.vault_id);
        }
        Some("invite") => println!("{}", open(&dir()?)?.invite()?),
        Some("join") => {
            let Some(inv) = a.get(2) else { bail!("missing invite") };
            let v = Vault::join(&dir()?, inv)?.shared();
            sync(&v, Mode::Once, &log).await?;
            println!("joined vault {}", v.lock().await.meta.vault_id);
        }
        Some("scan") => {
            let mut v = open(&dir()?)?;
            println!("changed: {:?}", v.scan_disk()?);
            sync(&v.shared(), Mode::Once, &log).await?;
        }
        Some("sync") => {
            let v = open(&dir()?)?.shared();
            sync(&v, if a.iter().any(|x| x == "--once") { Mode::Once } else { Mode::Live }, &log).await?;
        }
        Some("export") => {
            let dest = a.get(2).map(PathBuf::from).ok_or_else(|| anyhow::anyhow!("missing <dest>\n{USAGE}"))?;
            let mut v = open(&dir()?)?;
            let report = v.export_markdown(&dest)?;
            println!("exported {} notes and {} folders to {}", report.notes, report.folders, dest.display());
        }
        Some("import") => {
            let src = a.get(2).map(PathBuf::from).ok_or_else(|| anyhow::anyhow!("missing <src>\n{USAGE}"))?;
            let mut v = open(&dir()?)?;
            let report = v.import_markdown(&src)?;
            println!("imported {} notes and {} folders, skipped {}", report.imported, report.folders, report.skipped);
            sync(&v.shared(), Mode::Once, &log).await?;
        }
        Some("compact") => sync(&open(&dir()?)?.shared(), Mode::Compact, &log).await?,
        Some("status") => {
            let mut v = open(&dir()?)?;
            let unpushed = v.pending()?.len();
            println!("vault   {}\nserver  {}\nlast_seq {}\nunpushed docs {}", v.meta.vault_id, v.meta.server.as_deref().unwrap_or("(none, local only)"), v.meta.last_seq, unpushed);
            for (id, path) in v.entries() {
                println!("  {id}  {path}");
            }
        }
        _ => println!("{USAGE}"),
    }
    Ok(())
}

fn open(dir: &std::path::Path) -> anyhow::Result<Vault> {
    let mut v = Vault::open(dir)?;
    let (server, secret) = rhodon_core::default_server().unzip();
    let server = std::env::var("RHODON_SERVER").ok().or(server);
    let secret = std::env::var("RHODON_SERVER_SECRET").ok().or(secret);
    if server.is_some() {
        v.set_server(server, secret)?;
    }
    Ok(v)
}
