use serde::{Deserialize, Serialize};

// All blobs are base64 of AEAD ciphertext; the server never sees plaintext.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "t")]
pub enum C2S {
    Hello { vault: String, device: String, join_token: Option<String>, create_secret: Option<String> },
    Auth { sig: String },
    Pull { since: u64 },
    Push { cid: u64, doc: String, blob: String },
    Aware { blob: String },
    Compact { doc: String, upto: u64, blob: String },
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "t")]
pub enum S2C {
    Challenge { nonce: String },
    Ready,
    Update { seq: u64, doc: String, blob: String },
    Caught { seq: u64 },
    Ack { cid: u64, seq: u64 },
    Aware { blob: String },
    Err { msg: String },
}

pub fn auth_msg(vault: &str, nonce: &str) -> Vec<u8> {
    format!("rhodon-auth|{vault}|{nonce}").into_bytes()
}
