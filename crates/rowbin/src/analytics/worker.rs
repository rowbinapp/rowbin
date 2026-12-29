use super::{Request, engine};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    io::{Read, Seek},
    os::unix::process::CommandExt,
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

pub(super) fn invoke(request: Request, fds: Vec<i32>, stop: &CancellationToken) -> Result<Value> {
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
    // SAFETY: the descriptors are held by the caller until the child exits.
    // Only async-signal-safe fcntl calls run between fork and exec. Inherit
    // exactly these files without changing CLOEXEC in the multithreaded parent.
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
    Ok(result["result"].take())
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
