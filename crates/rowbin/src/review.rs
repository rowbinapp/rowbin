//! Revision-bound proposals, local review and controlled publication.
//! The decision is recorded in the same transaction as the new version.
use crate::{
    analytics,
    formats::{self, Change},
    sharing,
    store::{
        Snapshot, Store, backup, canonical, has_working_copy, hash, now, on_disk, persist, recent,
        request_path, required, uid,
    },
    versions, workspace,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

impl Store {
    /// Show the local user the direction and content of an MCP-initiated
    /// restore or publication before granting permission to write anything.
    pub(crate) fn version_review(&self, p: &Value) -> Result<Value> {
        let path = request_path(p)?;
        let restore = p["mode"] == "version_restore";
        let pair = {
            let db = self.db()?;
            let s = Snapshot::load(&db, &path)?;
            s.check(required(p, "revision")?)?;
            ensure!(
                p["localVersion"] == json!(s.local),
                "Conflict: local version changed during review"
            );
            if restore {
                (
                    s.bytes,
                    versions::bytes(&db, &path, required(p, "version")?)?,
                )
            } else {
                ensure!(
                    s.local.is_some() && !s.conflict,
                    "Conflict: check the original before replacing it"
                );
                let disk = on_disk(&path)?.context("Original file is missing")?;
                ensure!(hash(&disk) == s.base, "Conflict: original changed");
                (disk, s.bytes)
            }
        };
        let changes = versions::compare(&path, pair, &json!({"limit":12}))?;
        Ok(
            json!({"kind":"Version request","mode":p["mode"],"path":path,"origin":p["origin"],
            "revision":p["revision"],"version":p["version"],"preview":changes}),
        )
    }
    pub fn propose(
        &self,
        path: &Path,
        revision: &str,
        edits: &Value,
        job: Option<&str>,
    ) -> Result<Value> {
        self.propose_run(path, revision, edits, job, None, &Value::Null)
    }
    pub fn propose_run(
        &self,
        path: &Path,
        revision: &str,
        edits: &Value,
        job: Option<&str>,
        output: Option<crate::builtin::Output<'_>>,
        request: &Value,
    ) -> Result<Value> {
        ensure!(
            formats::kind(path)? != "pdf",
            "PDF files are read-only. Export text to edit a copy."
        );
        let s = self.snapshot(path)?;
        ensure!(s.dataset.is_none(), analytics::READ_ONLY);
        s.check(revision)?;
        ensure!(
            !s.conflict,
            "Resolve the disk conflict before proposing changes"
        );
        let ops: Vec<Change> = serde_json::from_value(edits.clone())?;
        let (bytes, preview) = formats::apply(s.kind, &s.bytes, &ops)?;
        ensure!(bytes != s.bytes, "No changes proposed");
        let id = uid();
        let mut connection = self.db()?;
        let db = connection.transaction()?;
        if let Some(share) = request["share"].as_str() {
            sharing::check_request(&db, request)?;
            if job.is_none() {
                db.execute(
                    "INSERT INTO share_proposals(id,share) VALUES(?,?)",
                    params![id, share],
                )?;
            }
        }
        let latest = Snapshot::load(&db, &s.path)?;
        latest.check(revision)?;
        ensure!(!latest.conflict, "Conflict: source changed during review");
        db.execute("INSERT INTO proposals(id,path,rev,edits,preview,status,created,job) VALUES(?,?,?,?,?,'pending',?,?)",
            params![id,s.path.to_string_lossy(),s.rev,edits.to_string(),serde_json::to_string(&preview)?,now(),job])?;
        if let Some(output) = output {
            db.execute(
                "INSERT INTO enrichment_runs(run,proposal,binding,fields,output) VALUES(?,?,?,?,?)",
                params![
                    output.run,
                    id,
                    output.binding,
                    json!(output.fields).to_string(),
                    json!(output.rows).to_string()
                ],
            )?;
        }
        db.commit()?;
        Ok(
            json!({"id":id,"revision":s.rev,"path":s.path,"preview":preview,"status":"pending","job":job}),
        )
    }
    pub fn proposals(&self, root: Option<&Path>, id: Option<&str>) -> Result<Value> {
        let db = self.db()?;
        let mut q=db.prepare("SELECT id,path,rev,preview,status,job FROM proposals WHERE (?1 IS NULL AND status='pending') OR id=?1 ORDER BY created DESC")?;
        let mut rows = q.query([id])?;
        let mut results = vec![];
        while let Some(row) = rows.next()? {
            let path: String = row.get(1)?;
            if root.is_some_and(|root| !Path::new(&path).starts_with(root)) {
                continue;
            }
            let preview: Value = serde_json::from_str(&row.get::<_, String>(3)?)?;
            results.push(json!({"id":row.get::<_,String>(0)?,"path":path,"revision":row.get::<_,String>(2)?,"preview":preview,"status":row.get::<_,String>(4)?,"job":row.get::<_,Option<String>>(5)?}));
            if results.len() >= 100 {
                break;
            }
        }
        Ok(Value::Array(results))
    }
    pub fn decide(&self, id: &str, approve: bool, save: bool) -> Result<Value> {
        self.review(id, approve, save, None, &Value::Null)
    }
    pub(crate) fn review(
        &self,
        id: &str,
        approve: bool,
        save: bool,
        to: Option<&str>,
        request: &Value,
    ) -> Result<Value> {
        let mut db = self.db()?;
        if request["share"].is_string() {
            sharing::check_request(&db, request)?;
            ensure!(
                !save && to.is_none() && sharing::files::owns(&db, id, request)?,
                "Proposal is outside this connection or stale"
            );
        }
        let (path, rev, edits): (String, String, String) = db
            .query_row(
                "SELECT path,rev,edits FROM proposals WHERE id=? AND status='pending'",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .context("Proposal already handled or missing")?;
        if !approve {
            db.execute("UPDATE proposals SET status='rejected' WHERE id=?", [id])?;
            return Ok(json!({"id":id,"status":"rejected","path":path,"saved":false}));
        }
        ensure!(
            !(save && to.is_some()),
            "Choose either a copy or replacement"
        );
        let path = Path::new(&path);
        ensure!(canonical(path)? == path, "File location changed");
        let s = Snapshot::load(&db, path)?;
        s.check(&rev)?;
        ensure!(!s.conflict, "Conflict: file changed since the proposal");
        let edits: Vec<Change> = serde_json::from_str(&edits)?;
        let (bytes, _) = formats::apply(s.kind, &s.bytes, &edits)?;
        let target = to.map(|p| canonical(Path::new(p))).transpose()?;
        if let Some(dest) = &target {
            ensure!(
                dest != path && formats::kind(dest)? == s.kind,
                "Choose a different file of the same type"
            );
            ensure!(
                !has_working_copy(&db, dest)?,
                "Destination has unsaved changes or an active local version"
            );
        } else if save {
            formats::guard(s.kind, &s.bytes, &bytes)?;
            backup(&mut db, path, &s.base)?;
        }
        let tx = db.transaction()?;
        let version = if let Some(dest) = &target {
            let id = versions::record(&tx, dest, &bytes, "agent", "Accepted into a new file")?;
            versions::prune(&tx, dest)?;
            recent(&tx, dest)?;
            id
        } else {
            s.keep(
                &tx,
                &bytes,
                "agent",
                &format!(
                    "Accepted {} proposed {}",
                    edits.len(),
                    if edits.len() == 1 {
                        "change"
                    } else {
                        "changes"
                    }
                ),
            )?
        };
        tx.execute("UPDATE proposals SET status='applied' WHERE id=?", [id])?;
        if save {
            versions::release(&tx, path)?;
            workspace::record(&tx, path, &hash(&bytes), "save")?;
            persist(path, &s.base, &bytes)?;
        } else if let Some(dest) = &target {
            workspace::record(&tx, dest, &hash(&bytes), "save")?;
            persist(dest, "", &bytes)?;
        }
        tx.commit()?;
        Ok(
            json!({"id":id,"status":"applied","path":target.as_deref().unwrap_or(path),"saved":save||target.is_some(),"version":version}),
        )
    }
}
