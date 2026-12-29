//! Private, local, length-framed RPC. Both the native window and CLI are clients.
#![cfg(unix)]
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::os::unix::process::CommandExt;
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};

// A v1 broker treats accepted edits as drafts and writes them to disk on
// Save. A local-only save must never be handed to that broker.
// Version 4 adds revocable MCP grants and standalone chat.
// Version 5 keeps stable document and chart references in sync with file operations.
// Version 6 keeps templates local and rejects references to them from MCP.
// Version 7 opens datasets without transferring their bytes to the editor.
// Version 8 adds revision-bound calculation evidence and record links.
pub const VERSION: u32 = 8;
pub const MAX_MESSAGE: usize = 128 * 1024 * 1024;

pub fn home() -> Result<PathBuf> {
    let path = match env::var_os("ROWBIN_HOME") {
        Some(dir) => std::path::absolute(dir)?,
        None => PathBuf::from(env::var_os("HOME").context("Set HOME or ROWBIN_HOME")?).join(
            if cfg!(target_os = "macos") {
                "Library/Application Support/Rowbin"
            } else {
                ".local/share/rowbin"
            },
        ),
    };
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)?;
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.permissions().mode() & 0o077 == 0,
        "Rowbin needs a private data directory with permissions 0700 at {}",
        path.display()
    );
    Ok(path)
}

pub fn socket() -> Result<PathBuf> {
    let home = home()?;
    let name = format!("workspace-v{VERSION}.sock");
    let addr = home.join(&name);
    if addr.as_os_str().len() < 102 {
        return Ok(addr);
    }
    // Darwin limits Unix-domain socket paths to 104 bytes. Use a private directory
    // keyed by the inode of a long, user-selected application support directory.
    let stat = home.metadata()?;
    let short = PathBuf::from(format!(
        "/tmp/rowbin-{}-{}-{}",
        stat.uid(),
        stat.dev(),
        stat.ino()
    ));
    if !short.exists() {
        match fs::DirBuilder::new().mode(0o700).create(&short) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e.into()),
            _ => (),
        }
    }
    let meta = short.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == stat.uid() && meta.mode() & 0o077 == 0,
        "Unsafe socket directory"
    );
    Ok(short.join(name))
}

pub async fn read(socket: &mut UnixStream) -> Result<Value> {
    let n = socket.read_u32().await? as usize;
    ensure!(
        n <= MAX_MESSAGE,
        "Workspace response exceeds the size limit"
    );
    let mut data = vec![0; n];
    socket.read_exact(&mut data).await?;
    Ok(serde_json::from_slice(&data)?)
}
pub async fn write(socket: &mut UnixStream, payload: &Value) -> Result<()> {
    let data = serde_json::to_vec(payload)?;
    ensure!(
        data.len() <= MAX_MESSAGE,
        "Workspace request exceeds the size limit"
    );
    socket.write_u32(data.len() as u32).await?;
    socket.write_all(&data).await?;
    Ok(())
}

async fn connect(cli: &Path) -> Result<UnixStream> {
    let path = socket()?;
    if let Ok(socket) = UnixStream::connect(&path).await {
        return Ok(socket);
    }
    // The service lock spans protocol versions. Don't ping the previous
    // broker here, since that would keep its five-minute idle timer alive.
    if (1..VERSION).any(|v| path.with_file_name(format!("workspace-v{v}.sock")).exists())
        && let Ok(lock) = fs::File::open(home()?.join("service.lock"))
        && matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock))
    {
        bail!(
            "An earlier Rowbin service is active. Close older Rowbin windows and clients, allow five minutes for the service to exit, then retry."
        );
    }
    let mut child = Command::new(cli)
        .arg("service")
        .process_group(0)
        .current_dir(home()?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("Could not start the Rowbin service at {}", cli.display()))?;
    // A concurrent launcher may have won the service lock.
    for _ in 0..180 {
        tokio::time::sleep(Duration::from_millis(35)).await;
        if let Ok(socket) = UnixStream::connect(&path).await {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(socket);
        }
        if let Some(status) = child.try_wait()?
            && !status.success()
        {
            bail!("Workspace service failed ({status}). Run rowbin service for diagnostics.");
        }
    }
    let _ = child.try_wait();
    bail!(
        "Timeout connecting to workspace service at {}",
        path.display()
    )
}

pub async fn request(cli: &Path, body: Value) -> Result<Value> {
    let mut socket = connect(cli).await?;
    write(&mut socket, &json!({"v":VERSION,"body":body})).await?;
    let mut response = tokio::time::timeout(Duration::from_secs(120), read(&mut socket))
        .await
        .context("Workspace timed out")??;
    if let Some(error) = response["error"].as_str() {
        bail!("{error}")
    }
    Ok(response["result"].take())
}

pub async fn call(body: Value) -> Result<Value> {
    request(&env::current_exe()?, body).await
}
