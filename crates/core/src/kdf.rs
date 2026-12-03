//! Argon2id key derivation for the encrypted workspace, through pqbox
//! (`pqbox::password::derive_key`). The 32 derived bytes are the vault's
//! XChaCha20-Poly1305 key, which the site uses with pqbox too.
//!
//! The costs belong to the vault's format version (2): pqbox's defaults,
//! 64 MiB, 3 passes, 1 lane. They are not options and are never read from
//! stored data, so nothing a page or a stored header says can change them.

use crate::error::{Error, Result};
use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct KdfOptions {
    pub passphrase: String,
}

/// Argon2id costs of vault format version 2.
pub fn params() -> pqbox::password::Params {
    pqbox::password::Params::default()
}

/// The vault key: Argon2id of the passphrase with `salt`, at the costs of
/// format version 2. pqbox refuses salts under 16 bytes.
pub fn derive_key(salt: &[u8], o: &KdfOptions) -> Result<[u8; 32]> {
    if o.passphrase.is_empty() {
        return Err(Error::option("the passphrase is empty"));
    }
    let derived = pqbox::password::derive_key(o.passphrase.as_bytes(), salt, params(), 32)
        .map_err(|e| Error::option(format!("key derivation: {e}")))?;
    let mut key = [0u8; 32];
    key.copy_from_slice(derived.as_bytes());
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(passphrase: &str) -> KdfOptions {
        KdfOptions {
            passphrase: passphrase.into(),
        }
    }

    #[test]
    fn format_v2_costs_are_pqbox_defaults() {
        let p = params();
        assert_eq!((p.m_cost, p.t_cost, p.p_cost), (64 * 1024, 3, 1));
    }

    #[test]
    fn argon2id_through_pqbox_salted_and_keyed_by_the_passphrase() {
        let a = derive_key(&[1; 16], &opts("correct horse")).unwrap();
        let direct = pqbox::password::derive_key(b"correct horse", &[1; 16], params(), 32).unwrap();
        assert_eq!(&a[..], direct.as_bytes());
        assert_ne!(a, derive_key(&[2; 16], &opts("correct horse")).unwrap());
        assert_ne!(a, derive_key(&[1; 16], &opts("wrong horse")).unwrap());
    }

    #[test]
    fn refuses_bad_inputs_and_cost_options() {
        assert!(derive_key(&[1; 8], &opts("x")).is_err());
        assert!(derive_key(&[1; 16], &opts("")).is_err());
        // Costs are not options: a request that names them is refused.
        let crafted = r#"{"passphrase":"x","memoryKib":1048576,"iterations":64}"#;
        assert!(serde_json::from_str::<KdfOptions>(crafted).is_err());
    }
}
