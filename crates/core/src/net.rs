use crate::crypto::{open, seal};
use crate::vault::Shared;
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ed25519_dalek::Signer;
use futures_util::{SinkExt, StreamExt};
use rhodon_proto::{auth_msg, C2S, S2C};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Once,
    Live,
    Service,
    Compact,
}

#[derive(Debug, Clone)]
pub enum Event {
    Online,
    Offline(String),
    Aware { doc: String, update: Vec<u8> },
}

pub enum Cmd {
    /// local docs changed: push them
    Poke,
    Aware { doc: String, update: Vec<u8> },
}

#[derive(Serialize, Deserialize)]
struct AwarePayload {
    d: String,
    u: String,
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type Tx = futures_util::stream::SplitSink<Ws, Message>;
type Rx = futures_util::stream::SplitStream<Ws>;

async fn send(tx: &mut Tx, m: &C2S) -> Result<()> {
    Ok(tx.send(Message::Text(serde_json::to_string(m)?)).await?)
}

async fn recv(rx: &mut Rx) -> Result<Option<S2C>> {
    while let Some(m) = rx.next().await {
        if let Message::Text(t) = m? {
            return Ok(Some(serde_json::from_str(&t)?));
        }
    }
    Ok(None)
}

#[derive(Default)]
struct Session {
    cid: u64,
    inflight: HashMap<u64, (String, String)>,
    inflight_sv: HashSet<(String, String)>,
}

impl Session {
    async fn push_pending(&mut self, v: &Shared, tx: &mut Tx) -> Result<()> {
        let (pending, key, vid, epoch) = {
            let mut g = v.lock().await;
            (g.pending()?, g.key(), g.meta.vault_id.clone(), g.meta.epoch)
        };
        for p in pending {
            if !self.inflight_sv.insert((p.doc.clone(), p.sv_hex.clone())) {
                continue;
            }
            self.cid += 1;
            let blob = B64.encode(seal(&key, &vid, &p.doc, "doc", epoch, &p.diff));
            self.inflight.insert(self.cid, (p.doc.clone(), p.sv_hex));
            send(tx, &C2S::Push { cid: self.cid, doc: p.doc, blob }).await?;
        }
        Ok(())
    }

    /// Returns (applied a remote update, caught up).
    async fn handle(&mut self, v: &Shared, m: S2C, emit: &(dyn Fn(Event) + Sync)) -> Result<(bool, bool)> {
        let mut g = v.lock().await;
        let (key, vid) = (g.key(), g.meta.vault_id.clone());
        match m {
            S2C::Update { seq, doc, blob } => {
                let plain = open(&key, &vid, &doc, "doc", &B64.decode(blob)?)?;
                g.apply(&doc, &plain)?;
                g.meta.last_seq = g.meta.last_seq.max(seq);
                return Ok((true, false));
            }
            S2C::Caught { .. } => return Ok((false, true)),
            S2C::Ack { cid, .. } => {
                if let Some((doc, sv)) = self.inflight.remove(&cid) {
                    self.inflight_sv.remove(&(doc.clone(), sv.clone()));
                    g.mark_pushed(&doc, sv)?;
                }
            }
            S2C::Aware { blob } => {
                if let Ok(p) = open(&key, &vid, "-", "aware", &B64.decode(blob)?) {
                    if let Ok(a) = serde_json::from_slice::<AwarePayload>(&p) {
                        if let Ok(update) = B64.decode(a.u) {
                            emit(Event::Aware { doc: a.d, update });
                        }
                    }
                }
            }
            S2C::Err { msg } => bail!("server: {msg}"),
            S2C::Challenge { .. } | S2C::Ready => {}
        }
        Ok((false, false))
    }
}

/// CLI entry: one-shot (Once/Compact) or a single live session (no reconnect).
pub async fn sync(v: &Shared, mode: Mode, log: &(dyn Fn(&str) + Sync)) -> Result<()> {
    let (keep, mut cmds) = tokio::sync::mpsc::unbounded_channel::<Cmd>();
    let local = (mode == Mode::Live).then(|| tokio::spawn(local(v.clone(), keep.clone())));
    let r = session(v, mode, &|_| {}, &mut cmds, log).await;
    if let Some(l) = local {
        l.abort();
    }
    v.lock().await.flush()?;
    r
}

/// Network-independent engine: persists/projects editor changes, folds external file edits into the CRDTs.
pub async fn local(v: Shared, poke: UnboundedSender<Cmd>) -> Result<()> {
    let dir = v.lock().await.dir.clone();
    let (wtx, mut wrx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let mut watcher = notify::recommended_watcher(move |r: notify::Result<notify::Event>| {
        if let Ok(e) = r {
            if !e.paths.iter().all(|p| p.components().any(|c| c.as_os_str() == ".rhodon")) {
                let _ = wtx.send(());
            }
        }
    })?;
    notify::Watcher::watch(&mut watcher, &dir, notify::RecursiveMode::Recursive)?;
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    loop {
        tokio::select! {
            Some(()) = wrx.recv() => {
                tokio::time::sleep(Duration::from_millis(60)).await;
                while wrx.try_recv().is_ok() {}
                v.lock().await.scan_disk()?;
                let _ = poke.send(Cmd::Poke);
            }
            _ = tick.tick() => { v.lock().await.flush()?; }
        }
    }
}

/// GUI entry: live sync forever with reconnect/backoff until `cmds` closes.
pub async fn run(v: Shared, events: UnboundedSender<Event>, mut cmds: UnboundedReceiver<Cmd>) {
    let mut wait = 1u64;
    loop {
        let emit = |e: Event| {
            let _ = events.send(e);
        };
        let started = std::time::Instant::now();
        let r = session(&v, Mode::Service, &emit, &mut cmds, &|_| {}).await;
        if cmds.is_closed() && cmds.is_empty() {
            return;
        }
        let msg = r.err().map(|e| format!("{e:#}")).unwrap_or_else(|| "disconnected".into());
        emit(Event::Offline(msg));
        if started.elapsed() > Duration::from_secs(30) {
            wait = 1;
        }
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = (wait * 2).min(15);
    }
}

async fn connect(v: &Shared) -> Result<(Tx, Rx)> {
    let (server, vid, dev, token, secret, sk) = {
        let g = v.lock().await;
        (g.meta.server.clone().context("vault has no server (init with --server)")?, g.meta.vault_id.clone(), g.device_pub(), g.meta.join_token.clone(), g.meta.server_secret.clone(), g.signing())
    };
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (ws, _) = connect_async(format!("{}/ws", server.trim_end_matches('/'))).await.context("connect")?;
    let (mut tx, mut rx) = ws.split();
    send(&mut tx, &C2S::Hello { vault: vid.clone(), device: dev, join_token: token, create_secret: secret }).await?;
    let Some(S2C::Challenge { nonce }) = recv(&mut rx).await? else { bail!("expected challenge") };
    send(&mut tx, &C2S::Auth { sig: B64.encode(sk.sign(&auth_msg(&vid, &nonce)).to_bytes()) }).await?;
    match recv(&mut rx).await? {
        Some(S2C::Ready) => Ok((tx, rx)),
        Some(S2C::Err { msg }) => bail!("server: {msg}"),
        _ => bail!("handshake failed"),
    }
}

async fn session(v: &Shared, mode: Mode, emit: &(dyn Fn(Event) + Sync), cmds: &mut UnboundedReceiver<Cmd>, log: &(dyn Fn(&str) + Sync)) -> Result<()> {
    v.lock().await.scan_disk()?;
    let (mut tx, mut rx) = connect(v).await?;
    let mut s = Session::default();
    let since = v.lock().await.meta.last_seq;
    send(&mut tx, &C2S::Pull { since }).await?;
    loop {
        let m = recv(&mut rx).await?.context("server closed during pull")?;
        if s.handle(v, m, emit).await?.1 {
            break;
        }
    }
    {
        let mut g = v.lock().await;
        g.flush()?;
        g.write_disk()?;
        g.save_meta()?;
    }
    s.push_pending(v, &mut tx).await?;

    if matches!(mode, Mode::Once | Mode::Compact) {
        while !s.inflight.is_empty() {
            let m = recv(&mut rx).await?.context("closed before all pushes were acked")?;
            s.handle(v, m, emit).await?;
        }
        if mode == Mode::Compact {
            let (key, vid, epoch, upto, docs) = {
                let mut g = v.lock().await;
                let ids = g.doc_ids();
                let docs: Vec<_> = ids.into_iter().map(|d| { let st = g.full_state(&d); (d, st) }).collect();
                (g.key(), g.meta.vault_id.clone(), g.meta.epoch, g.meta.last_seq, docs)
            };
            for (doc, state) in docs {
                let blob = B64.encode(seal(&key, &vid, &doc, "doc", epoch, &state));
                send(&mut tx, &C2S::Compact { doc, upto, blob }).await?;
            }
        }
        tx.close().await.ok();
        return Ok(());
    }

    emit(Event::Online);
    log("live: syncing (ctrl-c to stop)");
    let mut ping = tokio::time::interval(Duration::from_secs(25));
    loop {
        tokio::select! {
            m = recv(&mut rx) => {
                let Some(m) = m? else { bail!("server closed the connection") };
                if matches!(m, S2C::Update { .. }) {
                    v.lock().await.scan_disk()?;
                }
                let (applied, _) = s.handle(v, m, emit).await?;
                if applied {
                    let mut g = v.lock().await;
                    g.flush()?;
                    g.write_disk()?;
                    g.save_meta()?;
                }
                s.push_pending(v, &mut tx).await?;
            }
            c = cmds.recv() => match c {
                None => { tx.close().await.ok(); return Ok(()); }
                Some(Cmd::Poke) => s.push_pending(v, &mut tx).await?,
                Some(Cmd::Aware { doc, update }) => {
                    let (key, vid, epoch) = { let g = v.lock().await; (g.key(), g.meta.vault_id.clone(), g.meta.epoch) };
                    let plain = serde_json::to_vec(&AwarePayload { d: doc, u: B64.encode(update) })?;
                    send(&mut tx, &C2S::Aware { blob: B64.encode(seal(&key, &vid, "-", "aware", epoch, &plain)) }).await?;
                }
            },
            _ = ping.tick() => { tx.send(Message::Ping(vec![])).await?; }
            _ = tokio::signal::ctrl_c(), if mode == Mode::Live => { v.lock().await.flush()?; tx.close().await.ok(); return Ok(()); }
        }
    }
}
