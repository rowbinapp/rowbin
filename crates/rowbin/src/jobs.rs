//! Persisted runs and event cursors let a window reconnect to a running CLI job.
use crate::{
    agent,
    store::{Store, json_rows, now, required, uid},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{Mutex, oneshot};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Runtime {
    pub store: Store,
    pub(crate) indexer: crate::projects::Indexer,
    live: Arc<Mutex<HashMap<String, Running>>>,
    pub(crate) pages: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub(crate) analyses: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub(crate) exports: crate::pdf::Exports,
}
struct Running {
    cancel: CancellationToken,
    approval: Option<(String, oneshot::Sender<bool>)>,
}
#[derive(Clone)]
pub struct Job {
    pub id: String,
    pub runtime: Runtime,
    pub request: Value,
    pub cancel: CancellationToken,
}
impl Runtime {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            live: Default::default(),
            indexer: Default::default(),
            pages: Default::default(),
            analyses: Default::default(),
            exports: Default::default(),
        }
    }
    pub async fn idle(&self) -> bool {
        self.live.lock().await.is_empty() && !self.indexer.active()
    }
    pub async fn start(&self, mut p: Value, existing: Option<String>) -> Result<Value> {
        let mode = required(&p, "mode")?.to_string();
        ensure!(
            matches!(
                mode.as_str(),
                "ask"
                    | "chartSuggest"
                    | "shareAction"
                    | "projectChat"
                    | "projectExtract"
                    | "projectBatch"
                    | "projectWorkflow"
                    | "projectEnrich"
                    | "enrich"
                    | "command"
                    | "tool"
                    | "ocr"
                    | "pdfRead"
                    | "pdfExport"
                    | "version_restore"
                    | "replace_original"
            ),
            "Invalid job mode"
        );
        crate::templates::bind(&self.store, &mut p, existing.is_some())?;
        if mode.starts_with("project") {
            let store = self.store.clone();
            let resume = existing.is_some();
            p = tokio::task::spawn_blocking(move || crate::projects::prepare(&store, p, resume))
                .await??;
        }
        if matches!(mode.as_str(), "version_restore" | "replace_original") {
            ensure!(
                p["origin"].is_string() && p["origin"] == p["root"],
                "Use the authorized workspace for this operation"
            );
            let info = self.store.files("stat", &p)?;
            ensure!(
                required(&p, "revision")? == info["revision"],
                "Conflict: working version changed"
            );
            ensure!(info["kind"] != "pdf", "PDF files are read-only");
            if mode == "version_restore" {
                required(&p, "version")?;
            } else {
                ensure!(
                    info["localVersion"].is_string(),
                    "Choose a local working version to replace the original"
                );
            }
            p["localVersion"] = info["localVersion"].clone();
        }
        if mode == "ask" {
            required(&p, "prompt")?;
        }
        if mode == "enrich" {
            ensure!(
                p["fields"].as_array().is_some_and(|a| !a.is_empty()),
                "Choose at least one field"
            )
        }
        if matches!(mode.as_str(), "ocr" | "pdfRead" | "pdfExport") {
            let store = self.store.clone();
            p = tokio::task::spawn_blocking(move || crate::pdf::prepare(&store, p)).await??;
        }
        if matches!(mode.as_str(), "ask" | "enrich") {
            let mut sources = if let Some(items) = p["sources"].as_array() {
                items.clone()
            } else {
                vec![
                    json!({"path":p["path"],"sheet":p["sheet"],"range":p["range"],"revision":p["revision"],"root":p["root"],"share":p["share"]}),
                ]
            };
            ensure!(
                sources.len() <= 12 && (mode == "ask" || !sources.is_empty()),
                "Select one to twelve files"
            );
            for src in &mut sources {
                let store = self.store.clone();
                let input = src.clone();
                let snap = tokio::task::spawn_blocking(move || store.source(&input)).await??;
                if snap.dataset.is_some() {
                    ensure!(mode != "enrich", crate::analytics::READ_ONLY);
                    src["kind"] = json!(snap.kind);
                    src["engine"] = json!("duckdb");
                }
                if let Some(pdf) = &snap.pdf {
                    ensure!(
                        mode != "enrich",
                        "PDF files are read-only. Enrich a table instead."
                    );
                    pdf.range(src)?;
                    crate::pdf::languages(&self.store, src)?;
                    src["kind"] = json!("pdf");
                }
                if let Some(rev) = src["revision"].as_str() {
                    ensure!(
                        snap.rev == rev,
                        "A source has changed. Review the new contents and start again."
                    )
                }
                // A range without an explicit sheet is a selection on the
                // first worksheet. Bind it before the model can request a
                // different sheet with the same coordinates.
                if snap.kind == "xlsx"
                    && src["range"].is_string()
                    && src["sheet"].as_str().is_none_or(str::is_empty)
                {
                    let book = betteroffice_xlsx::Workbook::open_for_read(&snap.bytes)?;
                    src["sheet"] = json!(book.sheet(betteroffice_xlsx::SheetId(0))?.name);
                }
                src["revision"] = json!(snap.rev);
                src["path"] = json!(snap.path);
            }
            p["path"] = sources
                .first()
                .map(|s| s["path"].clone())
                .unwrap_or_default();
            p["sources"] = json!(sources);
        }
        if matches!(mode.as_str(), "ask" | "enrich" | "chartSuggest") {
            if p["provider"].as_str().is_none_or(|s| s.is_empty()) {
                p["provider"] = self.store.setting("defaultProvider")?;
            }
            required(&p, "provider").context("Choose a provider in Settings or use --provider")?;
            crate::providers::bind(&self.store, &mut p)?;
        }
        if p["providerBinding"].is_string() {
            crate::providers::bind_account(&self.store, &mut p).await?;
        }
        let mut live = self.live.lock().await;
        ensure!(live.len() < 8, "Eight jobs already running");
        if mode == "projectWorkflow" {
            crate::projects::check_workflow_idle(&*self.store.db()?, &p)?;
        }
        let thread = p["thread"].as_str().map(str::to_string).unwrap_or_else(uid);
        p["thread"] = json!(thread);
        let cancel = CancellationToken::new();
        let id = if let Some(id) = existing {
            ensure!(!live.contains_key(&id), "Job is already active");
            self.store.db()?.execute(
                "UPDATE jobs SET status='running',result=NULL,request=? WHERE id=?",
                params![p.to_string(), id],
            )?;
            id
        } else {
            let id = uid();
            self.store.db()?.execute(
                "INSERT INTO jobs(id,thread,request,status,created) VALUES(?,?,?,'running',?)",
                params![id, thread, p.to_string(), now()],
            )?;
            id
        };
        live.insert(
            id.clone(),
            Running {
                cancel: cancel.clone(),
                approval: None,
            },
        );
        drop(live);
        let job = Job {
            id: id.clone(),
            runtime: self.clone(),
            request: p,
            cancel,
        };
        tokio::spawn(async move {
            let inner = job.clone();
            let mut task = tokio::spawn(async move { inner.run().await });
            let result = tokio::select! {
                biased;
                _=job.cancel.cancelled()=>{task.abort();let _=task.await;("cancelled",json!({"error":"Cancelled"}))},
                v=&mut task=>match v{
                    Ok(Ok(v))=>("completed",v),
                    Ok(Err(e))=>("failed",json!({"error":format!("{e:#}")})),
                    Err(_)=>("failed",json!({"error":"The agent task stopped unexpectedly."})),
                }
            };
            if let Err(e) = job.complete(result.0, &result.1) {
                eprintln!("Job {}: {}", job.id, e)
            }
            job.runtime.live.lock().await.remove(&job.id);
        });
        Ok(json!({"id":id,"thread":thread,"status":"running"}))
    }
    pub(crate) async fn cancel_share(&self, share: &str) -> Result<()> {
        let ids = {
            let db = self.store.db()?;
            let mut q=db.prepare("SELECT id FROM jobs WHERE status IN ('running','waiting') AND json_extract(request,'$.share')=?")?;
            q.query_map([share], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        let live = self.live.lock().await;
        for id in ids {
            if let Some(entry) = live.get(&id) {
                entry.cancel.cancel();
            }
        }
        Ok(())
    }
    fn lookup(&self, id: &str, origin: &Value, resume: bool) -> Result<Value> {
        let db = self.store.db()?;
        // Polling a large batch should not repeatedly send its full file
        // manifest or preview. A resume always receives the original request.
        let mut info=db.query_row("SELECT thread,status,created,
            CASE WHEN ?2 OR json_type(request,'$.project') IS NOT 'text' THEN request
                 ELSE json_remove(json_set(request,'$.documents',json_array_length(request,'$.files')),
                   '$.files','$.preview','$.schema','$.providerBinding','$.projectScope') END,result FROM jobs WHERE id=?1",params![id,resume],|row|{
            Ok(json!({"id":id,"thread":row.get::<_,String>(0)?,"status":row.get::<_,String>(1)?,"created":row.get::<_,i64>(2)?,
                "request":row.get::<_,String>(3)?,"result":row.get::<_,Option<String>>(4)?}))
        }).optional()?.context("Unknown job ID")?;
        info["request"] = serde_json::from_str(info["request"].as_str().unwrap())?;
        ensure!(
            origin.is_null() || origin == &info["request"]["origin"],
            "Unknown job ID"
        );
        if let Some(result) = info["result"].as_str() {
            info["result"] = serde_json::from_str(result)?;
            if let (Some(project), Some(plan)) = (
                info["request"]["project"].as_str(),
                info["result"]["plan"].as_str(),
            ) {
                let pending: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM project_plans WHERE project=? AND id=?)",
                    params![project, plan],
                    |row| row.get(0),
                )?;
                info["result"]["planPending"] = json!(pending);
            }
        }
        Ok(info)
    }
    pub async fn handle(&self, op: &str, p: Value) -> Result<Value> {
        if op == "start" {
            return self.start(p, None).await;
        }
        if op == "jobs" {
            let db = self.store.db()?;
            // The local feed pages completed history. Running jobs and
            // approvals always stay visible, even with a history size of zero.
            let history = if p["thread"].is_null() && p["project"].is_null() {
                p["historyLimit"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
            } else {
                None
            };
            let items=json_rows(&db,"SELECT json_object('id',id,'thread',thread,'status',status,'created',created,
                'mode',json_extract(request,'$.mode'),'project',json_extract(request,'$.project'),
                'projectName',coalesce(json_extract(request,'$.projectName'),(SELECT name FROM projects WHERE projects.id=json_extract(jobs.request,'$.project'))),
                'path',json_extract(request,'$.path'),'client',json_extract(request,'$.client'),
                'shareTool',json_extract(request,'$.shareTool'),'external',json_extract(request,'$.origin') IS NOT NULL,
                'prompt',substr(coalesce(nullif(json_extract(request,'$.prompt'),''),json_extract(request,'$.name'),json_extract(request,'$.server') || ' · ' || coalesce(json_extract(request,'$.tool'),'List tools')),1,180),
                'provider',json_extract(request,'$.provider')) FROM jobs
                WHERE (?1 IS NULL OR thread=?1) AND (?2 IS NULL OR json_extract(request,'$.project')=?2) ORDER BY CASE WHEN ?1 IS NULL AND status='waiting' THEN 0 WHEN ?1 IS NULL AND status='running' THEN 1 ELSE 2 END,created DESC,rowid DESC
                LIMIT CASE WHEN ?3 IS NULL THEN 100 ELSE ?3 +
                    (SELECT count(*) FROM jobs WHERE status IN ('waiting','running')) END",
                params![p["thread"].as_str(),p["project"].as_str(),history])?;
            return Ok(json!(items));
        }
        let id = required(&p, "id")?;
        let mut job = self.lookup(id, &p["origin"], op == "resume")?;
        if !p["origin"].is_null() {
            ensure!(
                p["share"] == job["request"]["share"]
                    && p["projectGrant"] == job["request"]["projectGrant"]
                    && matches!(op, "job" | "cancel"),
                "Unknown job ID"
            );
            if !p["projectGrant"].is_null() {
                crate::projects::check_access(&self.store, &job["request"])?;
            }
        }
        match op {
            "job" => {
                let db = self.store.db()?;
                let mut stmt = db.prepare(
                    "SELECT id,payload FROM events WHERE job=? AND id>? ORDER BY id LIMIT 200",
                )?;
                let mut rows = stmt.query(params![id, p["after"].as_i64().unwrap_or(0)])?;
                let mut events = vec![];
                while let Some(row) = rows.next()? {
                    let mut event: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                    event["cursor"] = json!(row.get::<_, i64>(0)?);
                    events.push(event);
                }
                job["more"] = json!(events.len() == 200);
                job["events"] = json!(events);
                Ok(job)
            }
            "cancel" => {
                if let Some(entry) = self.live.lock().await.get(id) {
                    entry.cancel.cancel();
                }
                Ok(json!({"id":id,"cancelRequested":true}))
            }
            "resume" => {
                ensure!(
                    matches!(
                        job["status"].as_str(),
                        Some("cancelled" | "failed" | "interrupted")
                    ),
                    "Only stopped jobs can be resumed"
                );
                ensure!(
                    matches!(
                        job["request"]["mode"].as_str(),
                        Some(
                            "ask"
                                | "chartSuggest"
                                | "enrich"
                                | "ocr"
                                | "pdfRead"
                                | "pdfExport"
                                | "projectExtract"
                                | "projectChat"
                                | "projectBatch"
                                | "projectWorkflow"
                                | "projectEnrich"
                        )
                    ),
                    "Commands and external tool calls must be started explicitly"
                );
                self.start(job["request"].take(), Some(id.to_string()))
                    .await
            }
            "approve" => {
                let mut live = self.live.lock().await;
                let entry = live.get_mut(id).context("Job is no longer active")?;
                let key = required(&p, "approval")?;
                ensure!(
                    entry.approval.as_ref().is_some_and(|a| a.0 == key),
                    "Approval expired or already handled"
                );
                let (_, reply) = entry.approval.take().unwrap();
                let _ = reply.send(p["allow"] == true);
                Ok(json!(true))
            }
            _ => bail!("Unknown job action"),
        }
    }
}
impl Job {
    pub fn db(&self) -> &Store {
        &self.runtime.store
    }
    pub fn event(&self, payload: Value) -> Result<()> {
        self.db().db()?.execute(
            "INSERT INTO events (job,payload) VALUES (?,?)",
            params![self.id, payload.to_string()],
        )?;
        Ok(())
    }
    pub fn chunk(&self, s: &str) -> Result<()> {
        if !s.is_empty() {
            self.event(json!({"type":"delta","text":s}))?;
        }
        Ok(())
    }
    fn complete(&self, status: &str, output: &Value) -> Result<()> {
        if self.request["share"].is_string() {
            crate::sharing::log(self.db(), &self.request, status, Some(&self.id))?;
        }
        self.db().db()?.execute(
            "UPDATE jobs SET status=?,result=? WHERE id=?",
            params![status, output.to_string(), self.id],
        )?;
        Ok(())
    }
    pub async fn confirm(&self, description: Value) -> Result<()> {
        if self.request["share"].is_string() && crate::sharing::auto(self, &description)? {
            return Ok(());
        }
        let key = uid();
        let (tx, rx) = oneshot::channel();
        {
            let mut live = self.runtime.live.lock().await;
            let entry = live.get_mut(&self.id).context("Job stopped")?;
            ensure!(entry.approval.is_none(), "A review is already pending");
            entry.approval = Some((key.clone(), tx));
            self.event(json!({"type":"approval","id":key,"action":description}))?;
            self.db()
                .db()?
                .execute("UPDATE jobs SET status='waiting' WHERE id=?", [&self.id])?;
        }
        let ok = tokio::time::timeout(Duration::from_secs(600), rx)
            .await
            .context("Approval timed out")??;
        self.db()
            .db()?
            .execute("UPDATE jobs SET status='running' WHERE id=?", [&self.id])?;
        self.event(json!({"type":"decision","id":key,"allow":ok}))?;
        ensure!(ok, "Action declined");
        crate::sharing::recheck(self)?;
        Ok(())
    }
    async fn run(&self) -> Result<Value> {
        self.event(json!({"type":"started","mode":self.request["mode"]}))?;
        crate::sharing::recheck(self)?;
        if self.request["mode"] == "shareAction" {
            self.confirm(json!({"kind":"MCP access","client":self.request["client"],"tool":self.request["shareTool"],"arguments":self.request["arguments"]})).await?;
            let job = self.clone();
            return tokio::task::spawn_blocking(move || {
                crate::sharing::local(&job.runtime, job.request)
            })
            .await?;
        }
        if matches!(
            self.request["mode"].as_str(),
            Some("ocr" | "pdfRead" | "pdfExport")
        ) && self.request["share"].is_string()
        {
            self.confirm(json!({"kind":"MCP document","request":self.request}))
                .await?;
        }
        if matches!(
            self.request["mode"].as_str(),
            Some("ocr" | "pdfRead" | "pdfExport")
        ) {
            let job = self.clone();
            return tokio::task::spawn_blocking(move || crate::pdf::run_job(&job)).await?;
        }
        if matches!(
            self.request["mode"].as_str(),
            Some("version_restore" | "replace_original")
        ) {
            let input = self.request.clone();
            let store = self.db().clone();
            let review =
                tokio::task::spawn_blocking(move || store.version_review(&input)).await??;
            self.confirm(review).await?;
            let mut p = self.request.clone();
            let db = self.db().clone();
            return tokio::task::spawn_blocking(move || {
                let op = if p["mode"] == "version_restore" {
                    "restoreVersion"
                } else {
                    p["replaceOriginal"] = json!(true);
                    "save"
                };
                db.files(op, &p)
            })
            .await?;
        }
        if required(&self.request, "mode")?.starts_with("project") {
            return crate::projects::execute(self).await;
        }
        if !self.request["origin"].is_null()
            && !matches!(
                self.request["mode"].as_str(),
                Some("enrich" | "command" | "tool")
            )
        {
            self.confirm(json!({"kind":"MCP request","request":self.request}))
                .await?;
        }
        agent::execute(self).await
    }
}
