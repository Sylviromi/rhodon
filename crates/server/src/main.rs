use anyhow::Result;

fn arg(args: &[String], name: &str, default: &str) -> String {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned().unwrap_or(default.into())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let db = arg(&args, "--db", "rhodon.db");
    if args.first().map(String::as_str) == Some("dump") {
        return rhodon_server::dump(&db);
    }
    let bind = arg(&args, "--bind", "127.0.0.1:7420");
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    eprintln!("rhodon-server on ws://{bind}/ws, db {db}");
    let secret = std::env::var("RHODON_CREATE_SECRET").ok().or_else(|| args.iter().position(|a| a == "--create-secret").and_then(|i| args.get(i + 1)).cloned());
    let app_dir = args.iter().position(|a| a == "--app-dir").and_then(|i| args.get(i + 1)).map(std::path::PathBuf::from);
    rhodon_server::serve(listener, rhodon_server::open_db(&db)?, secret, app_dir).await
}
