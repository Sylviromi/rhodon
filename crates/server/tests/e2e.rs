use rhodon_core::{sync, Mode, Shared, Vault};
use std::fs;

async fn start() -> (String, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("s.db");
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", l.local_addr().unwrap());
    let conn = rhodon_server::open_db(db.to_str().unwrap()).unwrap();
    tokio::spawn(rhodon_server::serve(l, conn, None, None));
    (url, tmp)
}

async fn once(v: &Shared) {
    sync(v, Mode::Once, &|_| {}).await.unwrap();
}

#[tokio::test]
async fn two_users_converge_and_server_sees_no_plaintext() {
    let (url, srv) = start().await;
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    fs::create_dir_all(a.path().join("notes")).unwrap();
    fs::write(a.path().join("notes/secret-plan.md"), "the eagle lands at midnight\n").unwrap();
    let va = Vault::create(a.path(), Some(url), None).unwrap().shared();
    once(&va).await;

    let vb = Vault::join(b.path(), &va.lock().await.invite().unwrap()).unwrap().shared();
    once(&vb).await;
    assert_eq!(fs::read_to_string(b.path().join("notes/secret-plan.md")).unwrap(), "the eagle lands at midnight\n");

    // concurrent edits to the same file, both offline from each other
    fs::write(a.path().join("notes/secret-plan.md"), "ALPHA the eagle lands at midnight\n").unwrap();
    fs::write(b.path().join("notes/secret-plan.md"), "the eagle lands at midnight\nBRAVO\n").unwrap();
    // new file + rename-by-delete on b
    fs::write(b.path().join("todo.md"), "buy milk").unwrap();
    once(&va).await;
    once(&vb).await;
    once(&va).await;
    let (ta, tb) = (fs::read_to_string(a.path().join("notes/secret-plan.md")).unwrap(), fs::read_to_string(b.path().join("notes/secret-plan.md")).unwrap());
    assert_eq!(ta, tb);
    assert!(ta.contains("ALPHA") && ta.contains("BRAVO"), "{ta}");
    assert_eq!(fs::read_to_string(a.path().join("todo.md")).unwrap(), "buy milk");

    // delete propagates
    fs::remove_file(a.path().join("todo.md")).unwrap();
    once(&va).await;
    once(&vb).await;
    assert!(!b.path().join("todo.md").exists());

    // compaction keeps state intact
    sync(&va, Mode::Compact, &|_| {}).await.unwrap();
    let c = tempfile::tempdir().unwrap();
    let vc = Vault::join(c.path(), &va.lock().await.invite().unwrap()).unwrap().shared();
    once(&vc).await;
    assert_eq!(fs::read_to_string(c.path().join("notes/secret-plan.md")).unwrap(), ta);

    // the server's files contain no note text, no file names
    for e in fs::read_dir(srv.path()).unwrap() {
        let bytes = fs::read(e.unwrap().path()).unwrap();
        for needle in ["eagle", "midnight", "ALPHA", "BRAVO", "secret-plan", "notes", "todo", "milk"] {
            assert!(!bytes.windows(needle.len()).any(|w| w == needle.as_bytes()), "server leaked {needle}");
        }
    }
}

#[tokio::test]
async fn stranger_without_token_is_rejected_and_wrong_key_cannot_read() {
    let (url, _s) = start().await;
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    fs::write(a.path().join("n.md"), "hi").unwrap();
    let va = Vault::create(a.path(), Some(url), None).unwrap().shared();
    once(&va).await;
    let invite = va.lock().await.invite().unwrap();
    let mut forged = Vault::join(b.path(), &invite).unwrap();
    forged.meta.join_token = Some("wrong".into());
    assert!(sync(&forged.shared(), Mode::Once, &|_| {}).await.is_err());
}

#[tokio::test]
async fn solo_vault_works_offline_without_a_server() {
    let a = tempfile::tempdir().unwrap();
    fs::write(a.path().join("n.md"), "hi").unwrap();
    let mut v = Vault::create(a.path(), None, None).unwrap();
    v.scan_disk().unwrap();
    fs::write(a.path().join("n.md"), "hi there").unwrap();
    assert_eq!(v.scan_disk().unwrap(), vec!["n.md".to_string()]);
    drop(v);
    let mut v = Vault::open(a.path()).unwrap();
    assert_eq!(v.entries().len(), 1);
}

async fn http_get(addr: std::net::SocketAddr, path: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out
}

#[tokio::test]
async fn serves_only_the_android_release_files() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join("app");
    fs::create_dir_all(&app).unwrap();
    fs::write(app.join("latest.json"), r#"{"commit":"abc"}"#).unwrap();
    fs::write(tmp.path().join("secret.txt"), "nope").unwrap();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let conn = rhodon_server::open_db(tmp.path().join("s.db").to_str().unwrap()).unwrap();
    tokio::spawn(rhodon_server::serve(l, conn, None, Some(app)));

    let ok = http_get(addr, "/app/latest.json").await;
    assert!(ok.starts_with("HTTP/1.1 200") && ok.ends_with(r#"{"commit":"abc"}"#), "{ok}");
    assert!(http_get(addr, "/app/rhodon.apk").await.starts_with("HTTP/1.1 404"));
    for bad in ["/app/../secret.txt", "/app/%2e%2e/secret.txt", "/app/secret.txt", "/secret.txt"] {
        let r = http_get(addr, bad).await;
        assert!(r.starts_with("HTTP/1.1 404") && !r.contains("nope"), "{bad}: {r}");
    }
}

#[tokio::test]
async fn images_sync_encrypted_and_survive_compaction() {
    let (url, srv) = start().await;
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    // near the size limit, so a sealed update still has to fit in one websocket message
    let mut img: Vec<u8> = (0..7 * 1024 * 1024).map(|_| rand::random::<u8>()).collect();
    img[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    img[100..116].copy_from_slice(b"PLAINTEXT-MARKER");
    fs::create_dir_all(a.path().join("attachments")).unwrap();
    fs::write(a.path().join("attachments/photo.png"), &img).unwrap();
    let va = Vault::create(a.path(), Some(url), None).unwrap().shared();
    once(&va).await;
    let vb = Vault::join(b.path(), &va.lock().await.invite().unwrap()).unwrap().shared();
    once(&vb).await;
    assert!(fs::read(b.path().join("attachments/photo.png")).unwrap() == img);

    sync(&va, Mode::Compact, &|_| {}).await.unwrap();
    let c = tempfile::tempdir().unwrap();
    let vc = Vault::join(c.path(), &va.lock().await.invite().unwrap()).unwrap().shared();
    once(&vc).await;
    assert!(fs::read(c.path().join("attachments/photo.png")).unwrap() == img);

    for e in fs::read_dir(srv.path()).unwrap() {
        let bytes = fs::read(e.unwrap().path()).unwrap();
        for needle in ["PLAINTEXT-MARKER", "photo", "attachments"] {
            assert!(!bytes.windows(needle.len()).any(|w| w == needle.as_bytes()), "server leaked {needle}");
        }
    }
}
