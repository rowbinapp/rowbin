use crate::{
    jobs::Runtime,
    mcp, providers, query,
    store::{Store, required},
};
use anyhow::{Context, Result, ensure};
use rowbin_transport::{VERSION, home, read, socket, write};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{fs, path::PathBuf, sync::Arc, time::Duration};
use tokio::{io::AsyncReadExt, sync::Semaphore, time::timeout};
use tokio_util::sync::CancellationToken;

impl Runtime {
    async fn analyze(&self, body: Value, stop: CancellationToken) -> Result<Value> {
        let id = body["analysisId"].as_str().map(String::from);
        if let Some(id) = &id {
            let mut running = self.analyses.lock().await;
            ensure!(
                !id.is_empty() && id.len() <= 80 && !running.contains_key(id),
                "Invalid or duplicate analysis ID"
            );
            running.insert(id.clone(), stop.clone());
        }
        let store = self.store.clone();
        let result = tokio::task::spawn_blocking(move || {
            if body["op"] == "inspect" {
                store
                    .snapshot_with(&crate::store::request_path(&body)?, &stop)?
                    .inspect_with(&body, &stop)
            } else if body["op"] == "datasetCalculation" {
                crate::calculation::dataset(&store, &body, &stop)
            } else if body["op"] == "chart" {
                crate::charts::dispatch_with(&store, &body, &stop)
            } else {
                query::run_with(&store, &body, &stop)
            }
        })
        .await;
        if let Some(id) = id {
            self.analyses.lock().await.remove(&id);
        }
        result?
    }
    pub async fn dispatch(&self, body: Value) -> Result<Value> {
        let op = required(&body, "op")?.to_string();
        match op.as_str() {
            "shareClients" | "sharePreview" | "shareConnect" | "shareCandidates"
            | "shareAddProject" | "shareCall" | "shareCatalog" | "shareList" | "shareSave"
            | "shareRemove" | "shareInstall" | "shareVerify" | "shareLog" | "shareTask" => {
                crate::sharing::dispatch(self, &body).await
            }
            "pdfPage" | "pdfRender" | "pdfStop" | "pdfClear" => self.page(&op, body).await,
            "ocrPacks" => {
                let store = self.store.clone();
                tokio::task::spawn_blocking(move || crate::pdf::packs::list(&store)).await?
            }
            "ocrPackInstall" => {
                crate::pdf::packs::install(&self.store, required(&body, "code")?).await
            }
            "ocrPackRemove" => {
                let store = self.store.clone();
                let code = required(&body, "code")?.to_string();
                tokio::task::spawn_blocking(move || crate::pdf::packs::remove(&store, &code))
                    .await?
            }
            "ocrPackImport" => {
                let store = self.store.clone();
                let path = crate::store::canonical(std::path::Path::new(required(&body, "path")?))?;
                let code = required(&body, "code")?.to_string();
                let label = body["label"].as_str().map(ToOwned::to_owned);
                tokio::task::spawn_blocking(move || {
                    crate::pdf::packs::import(&store, &path, &code, label.as_deref())
                })
                .await?
            }
            "inspect" | "query" if crate::pdf::has_pdf(&body) => self.pdf_read(body).await,
            "cancelAnalysis" => {
                let id = required(&body, "analysisId")?;
                if let Some(token) = self.analyses.lock().await.get(id) {
                    token.cancel();
                }
                Ok(json!(true))
            }
            "inspect" | "query" | "datasetExport" | "datasetCalculation" | "chart" => {
                self.analyze(body, CancellationToken::new()).await
            }
            "pdfChunk" => self.exports.chunk(&body),
            "project" => {
                let runtime = self.clone();
                tokio::task::spawn_blocking(move || {
                    crate::projects::dispatch(&runtime.store, &runtime.indexer, &body)
                })
                .await?
            }
            "templates" => crate::templates::manage(&self.store, &body),
            "health" => Ok(json!({"version":env!("CARGO_PKG_VERSION"),"protocol":VERSION})),
            "start" | "job" | "jobs" | "cancel" | "resume" | "approve" => {
                self.handle(&op, body).await
            }
            "providerCatalog" | "refreshCatalog" | "providerChoices" | "providers"
            | "providerLogin" | "providerReconnect" | "providerDisconnect" | "providerSet"
            | "providerCheck" | "providerRemove" | "providerDefault" | "providerModels"
            | "settings" | "servers" | "commands" | "serverToken" | "setSettings" => {
                providers::manage(&self.store, &op, &body).await
            }
            "discover" => {
                let servers = self.store.setting("servers")?;
                let server = servers
                    .as_array()
                    .and_then(|a| {
                        a.iter()
                            .find(|s| s["name"] == body["name"] && s["enabled"] == true)
                    })
                    .context("Enable this server in Settings first")?;
                mcp::external(server, None).await
            }
            _ => {
                let store = self.store.clone();
                tokio::task::spawn_blocking(move || {
                    if op == "link" {
                        crate::links::make(&store, &body)
                    } else if op == "resolveLink" {
                        crate::links::resolve(&store, required(&body, "url")?)
                    } else {
                        let mut out = store.files(&op, &body)?;
                        if op == "proposals" && body["root"].is_string() {
                            mcp::visual::decorate(&store, &body, &mut out);
                        }
                        Ok(out)
                    }
                })
                .await?
            }
        }
    }
}
async fn respond(
    mut stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    state: Runtime,
) -> Result<()> {
    let mut envelope = timeout(Duration::from_secs(15), read(&mut stream)).await??;
    ensure!(envelope["v"] == VERSION, "Incompatible workspace version");
    let body = envelope["body"].take();
    let result = if matches!(
        body["op"].as_str(),
        Some("inspect" | "query" | "datasetExport" | "datasetCalculation" | "chart")
    ) && !crate::pdf::has_pdf(&body)
    {
        // The CLI owns this one-request socket. Ctrl-C must stop the worker
        // and discard any unfinished export even without a separate RPC.
        let token = CancellationToken::new();
        let future = state.analyze(body, token.clone());
        tokio::pin!(future);
        let mut byte = [0];
        tokio::select! {
            value=&mut future=>value,
            _=stream.read(&mut byte)=>{token.cancel();let _=future.await;return Ok(())}
        }
    } else {
        state.dispatch(body).await
    };
    let response = match result {
        Ok(data) => json!({"result":data}),
        Err(e) => json!({"error":format!("{e:#}")}),
    };
    timeout(Duration::from_secs(30), write(&mut stream, &response)).await??;
    Ok(())
}
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub async fn serve() -> Result<()> {
    let dir = home()?;
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("service.lock"))?;
    match lock.try_lock() {
        Ok(()) => (),
        Err(fs::TryLockError::WouldBlock) => return Ok(()),
        Err(e) => return Err(e.into()),
    }
    let path = socket()?;
    if path.exists() {
        fs::remove_file(&path)?;
    }
    let state = Runtime::new(Store::start(&dir)?);
    #[cfg(unix)]
    let listener = tokio::net::UnixListener::bind(&path)?;
    #[cfg(windows)]
    let mut listener = rowbin_transport::Listener::bind(&path)?;
    let _cleanup = Cleanup(path.clone());
    state.indexer.watch(state.store.clone());
    #[cfg(unix)]
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    let pool = Arc::new(Semaphore::new(16));
    loop {
        tokio::select! {
            incoming=listener.accept()=>{
                let (stream,_)=incoming?;
                let permit=pool.clone().acquire_owned().await?;
                let worker=state.clone();
                tokio::spawn(async move {
                    let _guard=permit;
                    if let Err(e)=respond(stream,worker).await{eprintln!("Workspace request: {e}")}
                });
            }
            _=tokio::signal::ctrl_c()=>break,
            _=tokio::time::sleep(Duration::from_secs(300))=>{
                if pool.available_permits()==16 && state.idle().await{break}
            }
        }
    }
    Ok(())
}
