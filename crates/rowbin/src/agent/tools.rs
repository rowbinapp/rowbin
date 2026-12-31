use crate::{
    builtin::{Chain, Tool},
    jobs::Job,
    mcp, providers, query,
    store::required,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    time::timeout,
};

fn enabled(cfg: &Value, key: &str) -> Result<Value> {
    cfg.as_array()
        .and_then(|items| {
            items
                .iter()
                .find(|s| s["name"] == key && s["enabled"] == true)
        })
        .cloned()
        .context("Tool disabled or missing")
}
pub fn available(job: &Job, kind: &str) -> Result<Vec<Value>> {
    Ok(job
        .db()
        .setting(kind)?
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["enabled"] == true && crate::sharing::integration(job, kind, v).is_ok())
        .map(|v| json!({"name":v["name"],"description":v["description"]}))
        .collect())
}
pub async fn external(job: &Job, request: &Value) -> Result<Value> {
    let server = enabled(&job.db().setting("servers")?, required(request, "server")?)?;
    crate::sharing::integration(job, "servers", &server)?;
    let name = request["tool"].as_str();
    if let Some(name) = name {
        ensure!(
            mcp::allowed(&server, name),
            "This MCP tool is not enabled for this server"
        );
    }
    let params = if request["arguments"].is_null() {
        json!({})
    } else {
        request["arguments"].clone()
    };
    ensure!(params.is_object(), "Use a JSON object for MCP arguments");
    job.confirm(json!({"kind":"MCP","server":server,"tool":name.unwrap_or("List tools"),"arguments":params})).await?;
    ensure!(
        server == enabled(&job.db().setting("servers")?, required(request, "server")?)?,
        "MCP settings changed during review. Submit a new request."
    );
    mcp::external(&server, name.map(|s| (s, params))).await
}

pub async fn command(job: &Job, request: &Value) -> Result<Value> {
    let spec = enabled(&job.db().setting("commands")?, required(request, "name")?)?;
    crate::sharing::integration(job, "commands", &spec)?;
    let executable = Path::new(required(&spec, "command")?).canonicalize()?;
    ensure!(
        providers::executable(&executable),
        "Command is not executable"
    );
    let mut args = mcp::args(&spec)?;
    args.extend(mcp::args(request)?);
    ensure!(args.len() <= 128, "Too many command arguments");
    let cwd = if let Some(folder) = spec["cwd"].as_str().filter(|s| !s.is_empty()) {
        Path::new(folder).canonicalize()?
    } else {
        rowbin_transport::home()?.join("commands")
    };
    let seconds = spec["timeout"].as_u64().unwrap_or(30).clamp(1, 180);
    job.confirm(
        json!({"kind":"Command","executable":executable,"args":args,"cwd":cwd,"timeout":seconds}),
    )
    .await?;
    ensure!(
        spec == enabled(&job.db().setting("commands")?, required(request, "name")?)?,
        "Command settings changed during review. Submit a new request."
    );
    if !cwd.exists() {
        std::fs::create_dir_all(&cwd)?;
    }
    let mut cmd = providers::command(&executable);
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn()?;
    #[cfg(unix)]
    let mut group = RunningGroup(child.id());
    #[cfg(windows)]
    let _job = crate::windows::job(child.id().context("Missing child process ID")?)?;
    let stdout = child.stdout.take().context("No command output stream")?;
    let stderr = child.stderr.take().context("No command error stream")?;
    let ((output, out_limit), (errors, err_limit), status) =
        timeout(Duration::from_secs(seconds), async {
            tokio::try_join!(
                capture(stdout, 128 * 1024),
                capture(stderr, 32 * 1024),
                child.wait()
            )
        })
        .await
        .context("Command timed out")??;
    #[cfg(unix)]
    {
        group.0 = None;
    }
    Ok(
        json!({"success":status.success(),"exitCode":status.code(),"stdout":String::from_utf8_lossy(&output),
        "stderr":String::from_utf8_lossy(&errors),"truncated":out_limit||err_limit}),
    )
}

// Keep draining a noisy command after the preview fills, or it will block
// forever trying to write to its full pipe.
async fn capture<R: AsyncRead + Unpin>(
    mut pipe: R,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut truncated = false;
    loop {
        let n = pipe.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        let take = n.min(limit - bytes.len());
        truncated |= take < n;
        bytes.extend_from_slice(&buffer[..take]);
    }
    Ok((bytes, truncated))
}
#[cfg(unix)]
struct RunningGroup(Option<u32>);
#[cfg(unix)]
impl Drop for RunningGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0
            && pid > 1
        {
            // SAFETY: process_group(0) above creates a dedicated group whose
            // id is exactly the PID returned by this child. No pointers.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}
pub async fn run(job: &Job, action: &Value, chain: Option<&Chain>) -> Result<Value> {
    let requested = required(action, "action")?;
    let name = match Tool::parse(requested) {
        Some(t) => t.op(),
        None => requested,
    };
    if chain.is_none() {
        ensure!(
            matches!(name, "mcp" | "command")
                && !(name == "mcp"
                    && matches!(action["server"].as_str(), Some("rowbin" | "builtin"))),
            "This action isn't available inside an enrichment row"
        );
    }
    let index = action["source"]
        .as_u64()
        .unwrap_or(1)
        .checked_sub(1)
        .context("Source indexes start at one")? as usize;
    let mut source = job.request["sources"]
        .as_array()
        .and_then(|s| s.get(index))
        .cloned()
        .context("Choose a selected source")?;
    job.event(json!({"type":"tool","action":name,"tool":Tool::parse(requested).map(Tool::name),"source":index+1,"sql":action["sql"]}))?;
    match name {
        "mcp" => external(job, action).await,
        "command" => command(job, action).await,
        "show_calculation" => {
            ensure!(
                job.request["origin"].is_null()
                    && source["project"].is_null()
                    && source["sql"].is_null()
                    && source["proposalId"].is_null(),
                "Choose a local attached table"
            );
            let group = required(action, "group")?;
            let category = required(action, "category")?;
            let mut y = vec![];
            if !action["value"].is_null() {
                y.push(required(action, "value")?);
            }
            let p = json!({"action":"calculation","source":source,"spec":{"x":group,"y":y,
                "aggregation":if y.is_empty(){"count"}else{"sum"}},"category":category,
                "section":"included","limit":12,"forAgent":true});
            let store = job.db().clone();
            let stop = job.cancel.clone();
            tokio::task::spawn_blocking(move || crate::charts::dispatch_with(&store, &p, &stop))
                .await?
        }
        "query" => {
            let sql = required(action, "sql")?;
            let p = json!({"sql":sql,"sources":job.request["sources"],"limit":150,
                "toolOwner":job.id,"previewOwner":chain.and_then(|c|c.preview_owner(&action["proposalId"])),"selectFor":action["selectFor"],"proposalId":action["proposalId"]});
            let store = job.db().clone();
            let stop = job.cancel.clone();
            Ok(tokio::task::spawn_blocking(move || query::run_with(&store, &p, &stop)).await??)
        }
        "inspect" => {
            if source["sheet"].is_null() {
                source["sheet"] = action["sheet"].clone();
            }
            for key in [
                "search",
                "offset",
                "limit",
                "columnOffset",
                "sort",
                "descending",
                "stats",
            ] {
                source[key] = action[key].clone();
            }
            super::inspect(job, source, action.get("range")).await
        }
        "propose" if chain.is_some() => {
            ensure!(source["engine"] != "duckdb", crate::analytics::READ_ONLY);
            let path = crate::store::request_path(&source)?;
            ensure!(
                crate::formats::kind(&path)? != "pdf",
                "PDF files are read-only"
            );
            let mut changes = action["changes"].clone();
            let edits = changes.as_array_mut().context("Missing changes")?;
            if matches!(crate::formats::kind(&path)?, "csv" | "xlsx") {
                for change in edits {
                    if let Some(sheet) = source["sheet"].as_str() {
                        ensure!(
                            change["sheet"].is_null() || change["sheet"] == sheet,
                            "Only the selected sheet can change"
                        );
                        change["sheet"] = json!(sheet);
                    }
                    if let Some(range) = source["range"].as_str() {
                        let area = crate::formats::table::range(range)?;
                        let key = if change["type"] == "addChart" {
                            "range"
                        } else {
                            "cell"
                        };
                        let target = crate::formats::table::range(required(change, key)?)?;
                        ensure!(
                            target.start.row >= area.start.row
                                && target.end.row <= area.end.row
                                && target.start.col >= area.start.col
                                && target.end.col <= area.end.col,
                            "Edit is outside the selected range"
                        );
                    }
                }
            } else if !source["selection"].is_null() || !source["range"].is_null() {
                let snap = job.db().source(&source)?;
                ensure!(
                    source["revision"] == snap.rev,
                    "Source changed. Start a new request."
                );
                crate::formats::sections::constrain(snap.kind, &snap.bytes, &source, edits)?;
            }
            if job.request["share"].is_string() {
                job.confirm(json!({"kind":"Proposal","changes":changes,"path":path}))
                    .await?;
            }
            let proposal = job.db().propose_run(
                &path,
                required(&source, "revision")?,
                &changes,
                Some(&job.id),
                None,
                &job.request,
            )?;
            job.event(json!({"type":"proposal","proposal":proposal}))?;
            Ok(
                json!({"pendingReview":proposal["id"],"summary":"Proposed changes await review. No files have changed."}),
            )
        }
        _ => bail!("This action isn't available"),
    }
}
