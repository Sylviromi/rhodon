use anyhow::{bail, Result};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::{extract::State, response::{IntoResponse, Response}, routing::get, Router};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use rhodon_proto::{auth_msg, C2S, S2C};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

#[derive(Clone)]
struct Fan {
    from: String,
    msg: S2C,
}

struct App {
    create_secret: Option<String>,
    db: Mutex<Connection>,
    hubs: Mutex<HashMap<String, broadcast::Sender<Fan>>>,
}

pub fn open_db(path: &str) -> Result<Connection> {
    let c = Connection::open(path)?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS vaults(id TEXT PRIMARY KEY, join_hash TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS devices(vault TEXT NOT NULL, pubkey TEXT NOT NULL, PRIMARY KEY(vault, pubkey));
         CREATE TABLE IF NOT EXISTS log(seq INTEGER PRIMARY KEY AUTOINCREMENT, vault TEXT NOT NULL, doc TEXT NOT NULL, blob BLOB NOT NULL);
         CREATE INDEX IF NOT EXISTS log_vault ON log(vault, seq);",
    )?;
    Ok(c)
}

/// `app_dir` holds the Android release (build.json, rhodon.apk) that phones update from.
pub async fn serve(listener: tokio::net::TcpListener, db: Connection, create_secret: Option<String>, app_dir: Option<std::path::PathBuf>) -> Result<()> {
    let app = Arc::new(App { create_secret, db: Mutex::new(db), hubs: Mutex::new(HashMap::new()) });
    let mut router = Router::new().route("/ws", get(upgrade)).with_state(app);
    if let Some(dir) = app_dir {
        // fixed names only, so no request can reach any other file
        for (name, mime) in [("build.json", "application/json"), ("latest.json", "application/json"), ("rhodon.apk", "application/vnd.android.package-archive")] {
            let path = dir.join(name);
            router = router.route(
                &format!("/app/{name}"),
                get(move || async move {
                    match tokio::fs::read(&path).await {
                        Ok(bytes) => ([(axum::http::header::CONTENT_TYPE, mime), (axum::http::header::CACHE_CONTROL, "no-cache")], bytes).into_response(),
                        Err(_) => axum::http::StatusCode::NOT_FOUND.into_response(),
                    }
                }),
            );
        }
    }
    axum::serve(listener, router).await?;
    Ok(())
}

async fn upgrade(State(app): State<Arc<App>>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(16 << 20).on_upgrade(move |s| async move {
        if let Err(e) = session(app, s).await {
            eprintln!("session ended: {e}");
        }
    })
}

async fn send(s: &mut WebSocket, m: &S2C) -> Result<()> {
    Ok(s.send(Message::Text(serde_json::to_string(m)?)).await?)
}

async fn recv(s: &mut WebSocket) -> Result<Option<C2S>> {
    while let Some(m) = s.recv().await {
        if let Message::Text(t) = m? {
            return Ok(Some(serde_json::from_str(&t)?));
        }
    }
    Ok(None)
}

fn token_hash(t: &str) -> String {
    hex::encode(Sha256::digest(t.as_bytes()))
}

async fn session(app: Arc<App>, mut s: WebSocket) -> Result<()> {
    let Some(C2S::Hello { vault, device, join_token, create_secret }) = recv(&mut s).await? else { bail!("expected hello") };
    if vault.is_empty() || vault.len() > 64 || !vault.bytes().all(|b| b.is_ascii_alphanumeric()) {
        bail!("bad vault id");
    }
    let pk: [u8; 32] = B64.decode(&device)?.try_into().map_err(|_| anyhow::anyhow!("bad device key"))?;
    let nonce = hex::encode(rand::random::<[u8; 16]>());
    send(&mut s, &S2C::Challenge { nonce: nonce.clone() }).await?;
    let Some(C2S::Auth { sig }) = recv(&mut s).await? else { bail!("expected auth") };
    let sig = Signature::from_slice(&B64.decode(sig)?)?;
    VerifyingKey::from_bytes(&pk)?.verify(&auth_msg(&vault, &nonce), &sig)?;

    let denied = {
        let db = app.db.lock().unwrap();
        let hash: Option<String> = db.query_row("SELECT join_hash FROM vaults WHERE id=?", [&vault], |r| r.get(0)).ok();
        let known: bool = db.query_row("SELECT 1 FROM devices WHERE vault=? AND pubkey=?", [&vault, &device], |_| Ok(())).is_ok();
        match (hash, known, join_token) {
            (_, true, _) => None,
            (None, _, Some(t)) if app.create_secret.is_none() || app.create_secret == create_secret => {
                db.execute("INSERT INTO vaults VALUES(?,?)", [&vault, &token_hash(&t)])?;
                db.execute("INSERT INTO devices VALUES(?,?)", [&vault, &device])?;
                None
            }
            (Some(h), false, Some(t)) if h == token_hash(&t) => {
                db.execute("INSERT INTO devices VALUES(?,?)", [&vault, &device])?;
                None
            }
            _ => Some("unknown device or bad join token"),
        }
    };
    if let Some(msg) = denied {
        send(&mut s, &S2C::Err { msg: msg.into() }).await?;
        bail!(msg);
    }

    let mut hub_rx = {
        let mut hubs = app.hubs.lock().unwrap();
        hubs.entry(vault.clone()).or_insert_with(|| broadcast::channel(1024).0).subscribe()
    };
    send(&mut s, &S2C::Ready).await?;

    loop {
        tokio::select! {
            m = recv(&mut s) => {
                let Some(m) = m? else { return Ok(()) };
                match m {
                    C2S::Pull { since } => {
                        let rows: Vec<(u64, String, Vec<u8>)> = {
                            let db = app.db.lock().unwrap();
                            let mut st = db.prepare("SELECT seq, doc, blob FROM log WHERE vault=? AND seq>? ORDER BY seq")?;
                            let r = st.query_map(params![vault, since as i64], |r| Ok((r.get::<_, i64>(0)? as u64, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
                            r
                        };
                        let mut max = since;
                        for (seq, doc, blob) in rows {
                            max = seq;
                            send(&mut s, &S2C::Update { seq, doc, blob: B64.encode(blob) }).await?;
                        }
                        send(&mut s, &S2C::Caught { seq: max }).await?;
                    }
                    C2S::Push { cid, doc, blob } => {
                        let seq = append(&app, &vault, &device, &doc, &blob)?;
                        send(&mut s, &S2C::Ack { cid, seq }).await?;
                    }
                    C2S::Compact { doc, upto, blob } => {
                        let bytes = B64.decode(&blob)?;
                        let db = app.db.lock().unwrap();
                        db.execute("DELETE FROM log WHERE vault=? AND doc=? AND seq<=?", params![vault, doc, upto as i64])?;
                        drop(db);
                        append(&app, &vault, &device, &doc, &B64.encode(bytes))?;
                    }
                    C2S::Aware { blob } => {
                        if let Some(h) = app.hubs.lock().unwrap().get(&vault) {
                            let _ = h.send(Fan { from: device.clone(), msg: S2C::Aware { blob } });
                        }
                    }
                    C2S::Hello { .. } | C2S::Auth { .. } => bail!("unexpected message"),
                }
            }
            f = hub_rx.recv() => match f {
                Ok(f) if f.from != device => send(&mut s, &f.msg).await?,
                Ok(_) => {}
                Err(e) => bail!("fan-out: {e}"),
            }
        }
    }
}

// insert + broadcast under the db lock so peers observe seq order
fn append(app: &App, vault: &str, device: &str, doc: &str, blob_b64: &str) -> Result<u64> {
    let bytes = B64.decode(blob_b64)?;
    let db = app.db.lock().unwrap();
    db.execute("INSERT INTO log(vault, doc, blob) VALUES(?,?,?)", params![vault, doc, bytes])?;
    let seq = db.last_insert_rowid() as u64;
    if let Some(h) = app.hubs.lock().unwrap().get(vault) {
        let _ = h.send(Fan { from: device.into(), msg: S2C::Update { seq, doc: doc.into(), blob: blob_b64.into() } });
    }
    Ok(seq)
}

pub fn dump(path: &str) -> Result<()> {
    let db = open_db(path)?;
    println!("== vaults");
    let mut st = db.prepare("SELECT v.id, v.join_hash, (SELECT count(*) FROM devices d WHERE d.vault=v.id), (SELECT count(*) FROM log l WHERE l.vault=v.id), (SELECT coalesce(sum(length(blob)),0) FROM log l WHERE l.vault=v.id) FROM vaults v")?;
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?)))? {
        let (id, jh, nd, nl, bytes) = r?;
        println!("vault {id}  devices={nd}  frames={nl}  bytes={bytes}  join_hash={}…", &jh[..12]);
    }
    println!("== log (what the server can see: seq, opaque doc id, size, first bytes of ciphertext)");
    let mut st = db.prepare("SELECT seq, doc, length(blob), hex(substr(blob,1,16)) FROM log ORDER BY seq")?;
    for r in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?)))? {
        let (seq, doc, len, head) = r?;
        println!("seq={seq:<4} doc={doc:<16} len={len:<6} blob={head}…");
    }
    Ok(())
}
