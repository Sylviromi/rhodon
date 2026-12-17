//! The phone app's Rust side: the same Session the desktop app uses, behind one
//! JSON call so Kotlin needs no binding per command.
use rhodon_session::Session;
use std::sync::Arc;

uniffi::setup_scaffolding!();

#[derive(Debug, uniffi::Error)]
#[uniffi(flat_error)]
pub enum CoreError {
    Failed(String),
}

impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let CoreError::Failed(m) = self;
        f.write_str(m)
    }
}

/// Session events ("doc-update", "attachment", "aware", "net") with their JSON payload.
#[uniffi::export(with_foreign)]
pub trait Events: Send + Sync {
    fn event(&self, name: String, payload: String);
}

#[derive(uniffi::Object)]
pub struct Core {
    rt: tokio::runtime::Runtime,
    s: Session,
}

#[uniffi::export]
impl Core {
    /// `config` holds the app's own files (the Tauri app used the same folder), `main` is where new vaults go.
    #[uniffi::constructor]
    pub fn new(config: String, main: String, events: Arc<dyn Events>) -> Arc<Self> {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("tokio runtime");
        let sink = Arc::new(move |name: &str, payload: serde_json::Value| events.event(name.into(), payload.to_string()));
        Arc::new(Self { rt, s: Session::new(config.into(), main.into(), sink) })
    }

    /// One session command with its arguments as a JSON object; returns the result as JSON.
    /// Blocks, so call it off the main thread.
    pub fn call(&self, cmd: String, args: String) -> Result<String, CoreError> {
        let args = serde_json::from_str(&args).map_err(|e| CoreError::Failed(e.to_string()))?;
        self.rt.block_on(self.s.call(&cmd, args)).map(|v| v.to_string()).map_err(CoreError::Failed)
    }

    /// Write what is still in memory to disk; the app calls this when it goes to the background.
    pub fn flush(&self) {
        self.rt.block_on(self.s.flush());
    }

    /// The sync server's address for plain HTTP (updates are served there).
    pub fn server_host(&self) -> String {
        rhodon_session::server_host()
    }
}
