//! Project-local recipes. A workflow owns its own input baseline. A pending run
//! lives in the project inbox, never in the register's single proposal slot.
use super::*;
use crate::store::hash;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

mod inputs;
mod proposals;
mod review;
#[cfg(test)]
mod tests;

use inputs::Snapshot;
pub(super) use proposals::{bind, extract};

pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch("
    CREATE TABLE IF NOT EXISTS project_workflows(
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, definition TEXT NOT NULL, scope TEXT NOT NULL,
      totals TEXT NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS by_workflow_project ON project_workflows(project,updated);
    CREATE TABLE IF NOT EXISTS workflow_inputs(
      workflow TEXT NOT NULL REFERENCES project_workflows(id) ON DELETE CASCADE,
      file TEXT NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
      revision TEXT NOT NULL, signature TEXT NOT NULL, skipped INTEGER NOT NULL,
      PRIMARY KEY(workflow,file));
    CREATE UNIQUE INDEX IF NOT EXISTS workflow_pending ON project_plans(project,json_extract(data,'$.workflow'))
        WHERE kind='workflow';
    CREATE INDEX IF NOT EXISTS workflow_jobs ON jobs(json_extract(request,'$.project'),json_extract(request,'$.workflow'),status)
        WHERE json_extract(request,'$.mode')='projectWorkflow';")?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    name: String,
    fields: Vec<String>,
    #[serde(default)]
    required: Option<Vec<String>>,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    filter: String,
    #[serde(default)]
    view: String,
    #[serde(default)]
    shared: bool,
}

impl Definition {
    fn parse(value: &Value) -> Result<Self> {
        let mut def: Self = serde_json::from_value(value.clone())?;
        def.name = title(&def.name)?.to_owned();
        if def.view.is_empty() {
            def.view = "all".into();
        }
        def.filter = def.filter.trim().to_owned();
        ensure!(
            def.filter.len() <= 512 && def.prompt.len() <= 12000 && !def.prompt.contains('\0'),
            "Shorten the document filter or instructions"
        );
        ensure!(
            matches!(
                def.kind.as_str(),
                "" | "pdf" | "md" | "txt" | "csv" | "docx" | "xlsx" | "parquet"
            ),
            "Choose a supported document type"
        );
        let fields: HashSet<_> = def.fields.iter().collect();
        ensure!(
            !fields.is_empty() && fields.len() == def.fields.len(),
            "Choose distinct register fields"
        );
        let required = def.required.get_or_insert_with(|| def.fields.clone());
        ensure!(
            required.iter().all(|k| fields.contains(k))
                && required.iter().collect::<HashSet<_>>().len() == required.len(),
            "Choose required fields from the selected columns"
        );
        Ok(def)
    }
    fn view(&self, proj: &Project) -> Result<Value> {
        records::view(proj, &json!({"view":self.view}))
    }
    fn scope(&self, proj: &Project) -> Result<String> {
        let view = self.view(proj)?;
        let mut selected = vec![];
        let mut extracts = 0;
        for key in &self.fields {
            let field = records::get_field(proj, key)?;
            selected.push(field);
            extracts += usize::from(field["type"] != "link");
            for dependency in [&field["lookup"]["field"], &field["currencyField"]] {
                if let Some(id) = dependency.as_str().filter(|s| *s != "document") {
                    selected.push(records::get_field(proj, id)?);
                }
            }
        }
        ensure!(
            extracts <= 20,
            "Select up to 20 extraction fields per workflow"
        );
        Ok(hash(&serde_json::to_vec(&(proj.scope(), selected, view))?))
    }
    fn includes(&self, row: &Value) -> bool {
        row["reference"] != true
            && (self.kind.is_empty() || row["kind"] == self.kind)
            && row["name"]
                .as_str()
                .is_some_and(|n| n.to_lowercase().contains(&self.filter.to_lowercase()))
    }
}

struct Workflow {
    id: String,
    version: i64,
    definition: Definition,
    scope: String,
    totals: Value,
}
impl Workflow {
    fn get(db: &Connection, proj: &Project, id: &str) -> Result<Self> {
        let (version,definition,scope,totals):(i64,String,String,String)=db.query_row(
            "SELECT version,definition,scope,totals FROM project_workflows WHERE id=? AND project=?",
            params![id,proj.id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))
        ).optional()?.context("Workflow unavailable in this project")?;
        Ok(Self {
            id: id.into(),
            version,
            definition: serde_json::from_str(&definition)?,
            scope,
            totals: decode(&totals)?,
        })
    }
    fn compatible(&self, proj: &Project) -> bool {
        self.definition.scope(proj).is_ok_and(|s| s == self.scope)
    }
    fn pending(&self, db: &Connection, proj: &Project) -> Result<Option<String>> {
        Ok(db.query_row("SELECT id FROM project_plans WHERE project=? AND kind='workflow' AND json_extract(data,'$.workflow')=?",
            params![proj.id,self.id],|r|r.get(0)).optional()?)
    }
    fn info(&self, db: &Connection, proj: &Project, detail: bool) -> Result<Value> {
        let history = crate::store::json_rows(
            db,
            "SELECT item FROM (
                SELECT json_set(detail,'$.created',created,'$.seq',seq) AS item,created,seq
                FROM project_history WHERE seq IN (
                    SELECT max(seq) FROM project_history
                    WHERE project=?1 AND action='workflow' AND json_extract(detail,'$.workflow')=?2
                    GROUP BY coalesce(json_extract(detail,'$.run'),seq))
                UNION ALL
                SELECT json_object('job',id,'status',status,'created',created),created,0
                FROM jobs WHERE json_extract(request,'$.mode')='projectWorkflow'
                    AND json_extract(request,'$.project')=?1 AND json_extract(request,'$.workflow')=?2
                    AND status IN ('failed','cancelled','interrupted')
            ) ORDER BY created DESC,seq DESC LIMIT ?3",
            params![proj.id, self.id, if detail { 50 } else { 1 }],
        )?;
        let mut out = json!({"id":self.id,"version":self.version,"definition":self.definition,"repair":!self.compatible(proj),
            "pending":self.pending(db,proj)?,"last":history.first()});
        out["job"] = json!(running(db, &proj.id, &self.id)?);
        if detail {
            out["history"] = json!(history);
        }
        Ok(out)
    }
    fn record(&self, db: &Connection, proj: &Project, mut event: Value) -> Result<()> {
        event["workflow"] = json!(self.id);
        event["workflowVersion"] = json!(self.version);
        history(db, &proj.id, None, None, "workflow", &event)
    }
}

// Prefill the local editor from accepted cells. Never copy a connected
// agent's prompt, an unreviewed request, credentials or provider settings.
pub(super) fn defaults(db: &Connection, proj: &Project) -> Result<Value> {
    let mut sheets = json!({});
    for field in proj.fields().iter().filter(|f| f["type"] == "link") {
        let file = required(&field["lookup"], "file")?;
        let name: Option<String> = db
            .query_row(
                "SELECT name FROM project_files WHERE id=? AND project=?",
                params![file, proj.id],
                |r| r.get(0),
            )
            .optional()?;
        sheets[file] = json!(name);
    }
    let mut q=db.prepare("SELECT DISTINCT c.field FROM project_cells c
        JOIN project_files f ON f.id=c.file
        WHERE f.project=? AND f.state='ready' AND (json_extract(c.manual,'$.value') IS NOT NULL OR
        (c.manual IS NULL AND json_extract(c.accepted,'$.revision')=f.revision AND json_extract(c.accepted,'$.superseded') IS NOT 1))")?;
    let reviewed = q
        .query_map([&proj.id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let local: Option<String>=db.query_row(
        "WITH accepted AS (SELECT DISTINCT json_extract(c.accepted,'$.run') AS job
          FROM project_cells c JOIN project_files f ON f.id=c.file
          WHERE f.project=?1 AND f.state='ready' AND c.manual IS NULL
          AND json_extract(c.accepted,'$.revision')=f.revision)
         SELECT json_extract(original.request,'$.prompt') FROM accepted a
         JOIN jobs batch ON batch.id=a.job
         JOIN project_history h ON h.project=?1 AND h.action='preview'
           AND json_extract(h.detail,'$.plan')=json_extract(batch.request,'$.plan')
         JOIN jobs original ON original.id=json_extract(h.detail,'$.job')
         WHERE batch.status='completed' AND json_extract(original.request,'$.mode') IN ('projectExtract','projectEnrich')
           AND json_extract(original.request,'$.origin') IS NULL AND json_extract(original.request,'$.share') IS NULL
           AND length(json_extract(original.request,'$.prompt'))>0
         ORDER BY batch.created DESC LIMIT 1", [&proj.id], |r|r.get(0)).optional()?;
    Ok(json!({"sheets":sheets,"reviewed":reviewed,"prompt":local}))
}

fn list(db: &Connection, proj: &Project, shared: bool) -> Result<Value> {
    let mut q =
        db.prepare("SELECT id FROM project_workflows WHERE project=? ORDER BY updated DESC,id")?;
    let mut items = vec![];
    for id in q.query_map([&proj.id], |r| r.get::<_, String>(0))? {
        let wf = Workflow::get(db, proj, &id?)?;
        if !shared {
            items.push(wf.info(db, proj, false)?);
        } else if wf.definition.shared && wf.compatible(proj) {
            items.push(json!({"id":wf.id,"name":wf.definition.name,"version":wf.version}));
        }
    }
    Ok(json!(items))
}

fn save(db: &Connection, proj: &Project, p: &Value, rows: &[Value]) -> Result<Value> {
    let definition = Definition::parse(&p["definition"])?;
    let scope = definition.scope(proj)?;
    let old = if let Some(id) = p["workflow"].as_str() {
        let wf = Workflow::get(db, proj, id)?;
        ensure!(
            p["version"] == wf.version,
            "Workflow changed. Reopen it before saving."
        );
        Some(wf)
    } else {
        None
    };
    let id = old.as_ref().map_or_else(uid, |wf| wf.id.clone());
    let version = old.as_ref().map_or(1, |wf| wf.version + 1);
    let totals = inputs::totals(proj, &definition, rows)?;
    let wf = Workflow {
        id,
        version,
        definition,
        scope,
        totals,
    };
    ensure!(
        wf.pending(db, proj)?.is_none(),
        "Finish or discard the pending review before editing this workflow."
    );
    ensure!(
        running(db, &proj.id, &wf.id)?.is_none(),
        "Stop the current workflow run before editing"
    );
    db.execute("INSERT INTO project_workflows(id,project,version,definition,scope,totals,updated) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version,definition=excluded.definition,scope=excluded.scope,updated=excluded.updated",
      params![wf.id,proj.id,version,serde_json::to_string(&wf.definition)?,wf.scope,wf.totals.to_string(),now()])?;
    // Renaming a workflow or changing agent access must not mark new inputs reviewed.
    if old.is_none_or(|prior| {
        prior.scope != wf.scope
            || prior.definition.kind != wf.definition.kind
            || prior.definition.filter != wf.definition.filter
            || prior.definition.required != wf.definition.required
    }) {
        inputs::seed(db, proj, &wf, rows)?;
    }
    history(
        db,
        &proj.id,
        None,
        None,
        "workflowSaved",
        &json!({"workflow":wf.id,"version":version,"name":wf.definition.name}),
    )?;
    touch(db, &proj.id)?;
    wf.info(db, proj, true)
}

fn request(db: &Connection, proj: &Project, p: &Value, rows: Vec<Value>) -> Result<Value> {
    let action = required(p, "action")?;
    let shared = p["share"].is_string();
    if shared {
        crate::sharing::check_request(db, p)?;
    }
    match action {
        "workflows" => return list(db, proj, shared),
        "workflow_save" => return save(db, proj, p, &rows),
        "workflow_apply" | "workflow_review" => return review::decide(db, proj, p, rows),
        _ => {}
    }
    let wf = Workflow::get(db, proj, required(p, "workflow")?)?;
    if shared {
        ensure!(wf.definition.shared, "Workflow unavailable in this project");
    }
    match action {
        "workflow_show" => wf.info(db, proj, true),
        "workflow_delete" => {
            check_idle(db, p)?;
            ensure!(
                p["confirm"] == true && p["version"] == wf.version,
                "Confirm deletion of the current workflow version"
            );
            if let Some(run) = wf.pending(db, proj)? {
                review::discard(db, proj, &wf, &run)?;
            }
            db.execute(
                "DELETE FROM project_workflows WHERE id=? AND project=?",
                params![wf.id, proj.id],
            )?;
            history(
                db,
                &proj.id,
                None,
                None,
                "workflowDeleted",
                &json!({"workflow":wf.id}),
            )?;
            touch(db, &proj.id)?;
            Ok(json!({"removed":wf.id}))
        }
        _ => {
            let snapshot = Snapshot::build(db, proj, &wf, rows, p["retrySkipped"] == true)?;
            if action == "workflow_preview" {
                return snapshot.preview(db, proj, &wf, p);
            }
            check_idle(db, p)?;
            proposals::stage(db, proj, &wf, &snapshot, p, None)
        }
    }
}

pub(super) fn handle(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let action = required(p, "action")?;
    let rows = if matches!(action, "workflows" | "workflow_show" | "workflow_delete")
        || (action == "workflow_review" && p["discard"] == true)
    {
        vec![]
    } else {
        records::unfiltered(store, proj, &Value::Null)?
    };
    let mut db = store.db()?;
    let tx = db.transaction()?;
    check_snapshot(&tx, proj)?;
    let mut out = request(&tx, proj, p, rows)?;
    tx.commit()?;
    drop(db);
    if let Some(run) = out["run"]
        .as_str()
        .filter(|_| matches!(action, "workflow_run" | "workflow_propose"))
    {
        let mut target = p.clone();
        target["kind"] = json!("review");
        target["id"] = json!(run);
        out["appLink"] = crate::links::make(store, &target)?["appLink"].clone();
    }
    Ok(out)
}

// The index and register are read without keeping a database lock during filesystem I/O.
fn check_snapshot(db: &Connection, proj: &Project) -> Result<()> {
    let current = load(db, &proj.id)?;
    ensure!(
        current.version == proj.version && current.epoch == proj.epoch,
        "Project changed. Refresh the preview."
    );
    Ok(())
}

pub(crate) fn revoke(db: &Connection, share: &str) -> Result<()> {
    let runs = crate::store::json_rows(
        db,
        "SELECT json_object('id',id,'project',project,'workflow',json_extract(data,'$.workflow'))
        FROM project_plans WHERE kind='workflow' AND json_extract(data,'$.share')=?",
        [share],
    )?;
    for run in runs {
        let proj = load(db, required(&run, "project")?)?;
        let wf = Workflow::get(db, &proj, required(&run, "workflow")?)?;
        review::discard(db, &proj, &wf, required(&run, "id")?)?;
    }
    Ok(())
}

fn running(db: &Connection, project: &str, workflow: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM jobs WHERE status IN ('running','waiting')
        AND json_extract(request,'$.mode')='projectWorkflow'
        AND json_extract(request,'$.project')=? AND json_extract(request,'$.workflow')=?",
            params![project, workflow],
            |r| r.get(0),
        )
        .optional()?)
}
pub(crate) fn check_idle(db: &Connection, p: &Value) -> Result<()> {
    ensure!(
        running(db, required(p, "project")?, required(p, "workflow")?)?.is_none(),
        "A workflow run is already in progress"
    );
    Ok(())
}

pub(super) fn discard_pending(db: &Connection, id: &str) -> Result<()> {
    let runs = crate::store::json_rows(
        db,
        "SELECT json_object('id',id,'workflow',json_extract(data,'$.workflow')) FROM project_plans WHERE kind='workflow' AND project=?",
        [id],
    )?;
    let proj = load(db, id)?;
    for run in runs {
        let wf = Workflow::get(db, &proj, required(&run, "workflow")?)?;
        review::discard(db, &proj, &wf, required(&run, "id")?)?;
    }
    Ok(())
}
