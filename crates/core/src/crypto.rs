use anyhow::{bail, Result};
use chacha20poly1305::{aead::{Aead, Payload}, KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use sha2::Sha256;

pub type Key = [u8; 32];

fn subkey(vault_key: &Key, kind: &str, doc: &str, epoch: u8) -> Key {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(None, vault_key)
        .expand(format!("rhodon/{kind}/{doc}/{epoch}").as_bytes(), &mut out)
        .unwrap();
    out
}

// shortcut: pow2 padding can double large frames, switch to fixed-size chunks when docs get big.
fn pad(plain: &[u8]) -> Vec<u8> {
    let n = (plain.len() + 4).max(256).next_power_of_two();
    let mut v = Vec::with_capacity(n);
    v.extend_from_slice(&(plain.len() as u32).to_le_bytes());
    v.extend_from_slice(plain);
    v.resize(n, 0);
    v
}

fn aad(vault: &str, doc: &str, kind: &str, epoch: u8) -> Vec<u8> {
    format!("{vault}|{doc}|{kind}|{epoch}").into_bytes()
}

/// frame = epoch(1) || nonce(24) || ciphertext(padded plaintext)
pub fn seal(key: &Key, vault: &str, doc: &str, kind: &str, epoch: u8, plain: &[u8]) -> Vec<u8> {
    let c = XChaCha20Poly1305::new(&subkey(key, kind, doc, epoch).into());
    let nonce: [u8; 24] = rand::random();
    let ct = c
        .encrypt(XNonce::from_slice(&nonce), Payload { msg: &pad(plain), aad: &aad(vault, doc, kind, epoch) })
        .unwrap();
    let mut out = vec![epoch];
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

pub fn open(key: &Key, vault: &str, doc: &str, kind: &str, frame: &[u8]) -> Result<Vec<u8>> {
    if frame.len() < 25 {
        bail!("frame too short");
    }
    let epoch = frame[0];
    let c = XChaCha20Poly1305::new(&subkey(key, kind, doc, epoch).into());
    let padded = c
        .decrypt(XNonce::from_slice(&frame[1..25]), Payload { msg: &frame[25..], aad: &aad(vault, doc, kind, epoch) })
        .map_err(|_| anyhow::anyhow!("decrypt failed (wrong key, tampered, or wrong doc)"))?;
    if padded.len() < 4 {
        bail!("bad padding");
    }
    let n = u32::from_le_bytes(padded[..4].try_into().unwrap()) as usize;
    if 4 + n > padded.len() {
        bail!("bad padding length");
    }
    Ok(padded[4..4 + n].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_tamper() {
        let k = [7u8; 32];
        let f = seal(&k, "v", "d", "doc", 0, b"hello");
        assert_eq!(open(&k, "v", "d", "doc", &f).unwrap(), b"hello");
        assert!(!f.windows(5).any(|w| w == b"hello"));
        let mut t = f.clone();
        *t.last_mut().unwrap() ^= 1;
        assert!(open(&k, "v", "d", "doc", &t).is_err());
        assert!(open(&[8u8; 32], "v", "d", "doc", &f).is_err());
        assert!(open(&k, "v", "other", "doc", &f).is_err());
        assert!(open(&k, "v", "d", "aware", &f).is_err());
        assert!(open(&k, "w", "d", "doc", &f).is_err());
    }

    #[test]
    fn padding_hides_small_lengths() {
        let k = [1u8; 32];
        assert_eq!(seal(&k, "v", "d", "doc", 0, b"a").len(), seal(&k, "v", "d", "doc", 0, &[0u8; 200]).len());
    }
}
