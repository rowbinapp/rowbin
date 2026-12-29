use super::{Request, engine};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::{fd::AsRawFd, unix::process::CommandExt};
use std::{
    fs::File,
    io::{Read, Seek},
    process::{Command, Stdio},
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

const TIMEOUT: Duration = Duration::from_secs(90);
static POOL: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());
struct Permit;
impl Drop for Permit {
    fn drop(&mut self) {
        *POOL.0.lock().unwrap() -= 1;
        POOL.1.notify_one();
    }
}

#[cfg(target_os = "macos")]
fn over_budget(id: u32) -> bool {
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
    let len = std::mem::size_of::<libc::proc_taskinfo>() as i32;
    // SAFETY: proc_pidinfo fills this exact structure for PROC_PIDTASKINFO.
    unsafe {
        libc::proc_pidinfo(
            id as i32,
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        ) == len
            && info.assume_init().pti_resident_size > 1536 * 1024 * 1024
    }
}
#[cfg(not(target_os = "macos"))]
fn over_budget(_: u32) -> bool {
    false
}

#[cfg(unix)]
pub(super) fn slot(file: &File, _: usize) -> i32 {
    file.as_raw_fd()
}
#[cfg(unix)]
pub(super) fn slot_path(n: i32) -> String {
    format!("/dev/fd/{n}")
}

// Windows has no /dev/fd. Give DuckDB only generated names in the worker's
// private directory. Never reopen a user path to stage a source or an export.
#[cfg(windows)]
pub(super) fn slot(_: &File, index: usize) -> i32 {
    index as i32
}
#[cfg(windows)]
pub(super) fn slot_path(n: i32) -> String {
    format!("slot-{n}.bin")
}

#[cfg(any(windows, test))]
fn copy_slot(
    mut from: &File,
    mut to: &File,
    stop: &CancellationToken,
    start: Instant,
) -> Result<()> {
    use std::io::Write;
    from.rewind()?;
    let mut left = from.metadata()?.len();
    let mut buf = vec![0; 256 * 1024];
    while left > 0 {
        ensure!(!stop.is_cancelled(), "Cancelled");
        ensure!(
            start.elapsed() < TIMEOUT,
            "Dataset exceeded its time budget."
        );
        let chunk = left.min(buf.len() as u64) as usize;
        from.read_exact(&mut buf[..chunk])?;
        to.write_all(&buf[..chunk])?;
        left -= chunk as u64;
    }
    Ok(())
}

pub(super) fn invoke(
    request: Request,
    inputs: &[File],
    export: Option<&File>,
    stop: &CancellationToken,
) -> Result<Value> {
    let start = Instant::now();
    let mut active = POOL.0.lock().unwrap();
    while *active >= 2 {
        ensure!(!stop.is_cancelled(), "Cancelled");
        ensure!(
            start.elapsed() < TIMEOUT,
            "Dataset workers are busy. Retry this request."
        );
        active = POOL
            .1
            .wait_timeout(active, Duration::from_millis(50))
            .unwrap()
            .0;
    }
    *active += 1;
    drop(active);
    let _permit = Permit;
    ensure!(!stop.is_cancelled(), "Cancelled");
    // Parent owns the scratch directory even when the child is killed.
    let temp = tempfile::Builder::new().prefix("rowbin-query-").tempdir()?;
    let mut input = tempfile::tempfile()?;
    serde_json::to_writer(&input, &request)?;
    input.rewind()?;
    let mut out = tempfile::tempfile()?;
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg("analytics-worker")
        .env_clear()
        .env("HOME", temp.path())
        .env("TMPDIR", temp.path())
        .current_dir(temp.path())
        .stdin(input)
        .stdout(out.try_clone()?)
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        for key in ["TEMP", "TMP", "USERPROFILE"] {
            cmd.env(key, temp.path());
        }
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
        for (source, file) in request.sources.iter().zip(inputs) {
            let staged = File::create_new(temp.path().join(slot_path(source.slot)))?;
            copy_slot(file, &staged, stop, start).context("Could not stage the dataset")?;
        }
        if let Some(file) = export {
            File::create_new(temp.path().join(slot_path(slot(file, inputs.len()))))?;
        }
    }
    #[cfg(unix)]
    let fds: Vec<_> = inputs
        .iter()
        .chain(export)
        .map(AsRawFd::as_raw_fd)
        .collect();
    // SAFETY: the descriptors are held by the caller until the child exits.
    // Only async-signal-safe fcntl calls run between fork and exec. Inherit
    // exactly these files without changing CLOEXEC in the multithreaded parent.
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(move || {
            for &fd in &fds {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().context("Could not start the dataset worker")?;
    #[cfg(windows)]
    let _group = crate::windows::job(child.id()).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    loop {
        if let Some(status) = child.try_wait()? {
            ensure!(
                status.success(),
                "Dataset worker stopped. Check the file and query complexity."
            );
            break;
        }
        if stop.is_cancelled() || start.elapsed() > TIMEOUT || over_budget(child.id()) {
            let _ = child.kill();
            let _ = child.wait();
            if stop.is_cancelled() {
                bail!("Cancelled");
            }
            bail!("Dataset exceeded its time or memory budget. Reduce the query scope.");
        }
        std::thread::sleep(Duration::from_millis(12));
    }
    ensure!(
        out.metadata()?.len() <= 16 * 1024 * 1024,
        "Dataset result too large. Select fewer columns."
    );
    out.rewind()?;
    let mut bytes = vec![];
    out.read_to_end(&mut bytes)?;
    let mut result: Value = serde_json::from_slice(&bytes).context("Invalid dataset response")?;
    if let Some(error) = result["error"].as_str() {
        bail!("{error}");
    }
    #[cfg(windows)]
    if let Some(file) = export {
        let path = temp.path().join(slot_path(slot(file, inputs.len())));
        let staged = crate::windows::open(&path, false)?;
        copy_slot(&staged, file, stop, start).context("Could not copy the dataset export")?;
    }
    Ok(result["result"].take())
}

#[test]
fn staged_copy_rewinds_and_obeys_cancellation() -> Result<()> {
    use std::io::Write;
    let mut source = tempfile::tempfile()?;
    let mut dest = tempfile::tempfile()?;
    let data = vec![42; 300_000];
    source.write_all(&data)?;
    let stop = CancellationToken::new();
    copy_slot(&source, &dest, &stop, Instant::now())?;
    dest.rewind()?;
    let mut bytes = Vec::new();
    dest.read_to_end(&mut bytes)?;
    assert_eq!(bytes, data);
    stop.cancel();
    assert!(copy_slot(&source, &dest, &stop, Instant::now()).is_err());
    assert_eq!(dest.metadata()?.len(), data.len() as u64);
    Ok(())
}

pub fn main() -> Result<()> {
    let request: Request = serde_json::from_reader(std::io::stdin().lock())?;
    let response = match engine::execute(request) {
        Ok(result) => json!({"result":result}),
        Err(err) => json!({"error":format!("{err:#}").chars().take(4096).collect::<String>()}),
    };
    serde_json::to_writer(std::io::stdout().lock(), &response)?;
    Ok(())
}
