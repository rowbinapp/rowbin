//! Only presence flags are persisted in the workspace. A token is scoped to
//! the data directory, connection type, name and exact destination URL.
use crate::store::{hash, required};
use anyhow::{Context, Result, ensure};
use serde_json::Value;

#[cfg(target_os = "macos")]
fn credential(profile: &Value) -> Result<keyring::Entry> {
    let (kind, name) = match profile["id"].as_str() {
        Some(id) => ("provider", id),
        None => ("mcp", required(profile, "name")?),
    };
    let home = rowbin_transport::home()?.canonicalize()?;
    let destination = required(profile, "url")?;
    let key = hash(&serde_json::to_vec(&(home, kind, name, destination))?);
    Ok(keyring::Entry::new(
        "app.rowbin.desktop",
        &format!("{kind}-{key}"),
    )?)
}

pub fn read(profile: &Value) -> Result<Option<String>> {
    if profile["keySet"] != true {
        return Ok(None);
    }
    #[cfg(target_os = "macos")]
    return Ok(Some(
        credential(profile)?
            .get_password()
            .context("Could not read the connection token from Keychain")?,
    ));
    #[cfg(not(target_os = "macos"))]
    anyhow::bail!("Keychain support currently requires macOS")
}

pub fn store(profile: &Value, token: &str) -> Result<()> {
    ensure!(
        token.len() <= 16384 && !token.contains(['\r', '\n', '\0']),
        "Enter one single-line token"
    );
    #[cfg(target_os = "macos")]
    {
        if token.is_empty() {
            match credential(profile)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => (),
                Err(e) => return Err(e.into()),
            }
        } else {
            credential(profile)?.set_password(token)?;
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    anyhow::bail!("Keychain support currently requires macOS")
}
