pub mod crypto;
pub mod net;
pub mod vault;
pub use net::{sync, Mode};
pub use vault::{Shared, Vault};
pub use net::{local, run, Cmd, Event};

pub const SERVER: &str = "ws://144.225.242.173:7421";
pub const SECRET: &str = "e4fea112a525760bd0ecf2d277e45eb9d992c1cec2058995";
