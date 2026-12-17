pub mod crypto;
pub mod net;
pub mod vault;
pub use net::{sync, Mode};
pub use vault::{Shared, Vault};
pub use net::{local, run, Cmd, Event};

/// The default sync server and its vault-creation secret, set at build time (see build.rs); None when the build has none.
pub fn default_server() -> Option<(String, String)> {
    let (server, secret) = (env!("RHODON_DEFAULT_SERVER"), env!("RHODON_DEFAULT_SECRET"));
    (!server.is_empty()).then(|| (server.into(), secret.into()))
}
