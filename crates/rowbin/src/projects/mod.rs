//! A project is private metadata over approved, canonical folders. All
//! document operations continue to go through the same Store as the editors.
mod agent;
pub(crate) mod calculation;
mod extraction;
pub(crate) mod files;
mod index;
mod page;
mod records;
mod workflows;

use crate::store::{Store, now, required, uid};
use crate::workspace::{Authorization, Index, Session};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

pub use agent::{execute, prepare};
pub(crate) use extraction::amounts;
pub use index::Indexer;
pub(crate) use workflows::check_idle as check_workflow_idle;
pub(crate) use workflows::revoke as revoke_workflows;

// Runs inside the workspace upgrade transaction. The full text index is
// derived from passages. A cascading file removal also removes its FTS data.
pub fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch("
    CREATE TABLE IF NOT EXISTS projects(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, roots TEXT NOT NULL, ignored TEXT NOT NULL DEFAULT '[]',
      layout TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, epoch INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0, scan INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'queued',
      progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, scanned INTEGER NOT NULL DEFAULT 0,
      message TEXT, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS project_references(
      project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      document TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, PRIMARY KEY(project,document));
    CREATE TABLE IF NOT EXISTS project_files(
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL, stamp TEXT NOT NULL,
      revision TEXT NOT NULL, state TEXT NOT NULL, error TEXT, count INTEGER NOT NULL DEFAULT 0,
      reviewed TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, UNIQUE(project,path));
    CREATE INDEX IF NOT EXISTS by_project_file ON project_files(project,state,name);
    CREATE TABLE IF NOT EXISTS passages(
      id INTEGER PRIMARY KEY, file TEXT NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
      part INTEGER NOT NULL, location TEXT NOT NULL, sheet TEXT NOT NULL, method TEXT NOT NULL,
      confidence REAL, body TEXT NOT NULL, cells TEXT);
    CREATE INDEX IF NOT EXISTS by_file_part ON passages(file,sheet,part);
    CREATE VIRTUAL TABLE IF NOT EXISTS passage_fts USING fts5(body,content='passages',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS index_passage AFTER INSERT ON passages BEGIN
      INSERT INTO passage_fts(rowid,body) VALUES(new.id,new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS unindex_passage AFTER DELETE ON passages BEGIN
      INSERT INTO passage_fts(passage_fts,rowid,body) VALUES('delete',old.id,old.body);
    END;
    CREATE TABLE IF NOT EXISTS project_cells(
      file TEXT NOT NULL REFERENCES project_files(id) ON DELETE CASCADE, field TEXT NOT NULL,
      accepted TEXT, proposed TEXT, manual TEXT, PRIMARY KEY(file,field));
    CREATE TABLE IF NOT EXISTS link_checks(
      file TEXT NOT NULL REFERENCES project_files(id) ON DELETE CASCADE, field TEXT NOT NULL,
      signature TEXT NOT NULL, PRIMARY KEY(file,field));
    CREATE TABLE IF NOT EXISTS project_plans(
      id TEXT PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS project_pending ON project_plans(project,created);
    CREATE TABLE IF NOT EXISTS project_history(
      seq INTEGER PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file TEXT,field TEXT,action TEXT NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS project_activity ON project_history(project,seq);
    UPDATE projects SET state='queued',scan=max(1,scan) WHERE paused=0;")?;
    workflows::migrate(db)
}

#[derive(Clone)]
struct Project {
    id: String,
    name: String,
    roots: Vec<PathBuf>,
    ignored: Vec<String>,
    layout: Value,
    version: i64,
    epoch: i64,
}

fn decode(s: &str) -> Result<Value> {
    Ok(serde_json::from_str(s)?)
}
fn strings<'a>(v: &'a Value, key: &str) -> Result<Vec<&'a str>> {
    v[key]
        .as_array()
        .context(format!("Expected {key} list"))?
        .iter()
        .map(|a| {
            a.as_str()
                .filter(|s| !s.trim().is_empty())
                .context("Empty list item")
        })
        .collect()
}
fn array<'a>(v: &'a Value, key: &str) -> Result<&'a Vec<Value>> {
    v[key].as_array().context(format!("Expected {key} list"))
}
fn limited(s: &str, limit: usize) -> String {
    s.chars().take(limit).collect()
}
fn title(s: &str) -> Result<&str> {
    let s = s.trim();
    ensure!(
        !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control),
        "Choose a short, single-line name"
    );
    Ok(s)
}

fn load(db: &Connection, id: &str) -> Result<Project> {
    let raw = db
        .query_row(
            "SELECT name,roots,ignored,layout,version,epoch FROM projects WHERE id=?",
            [id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()?
        .context("Unknown project")?;
    Ok(Project {
        id: id.to_owned(),
        name: raw.0,
        roots: serde_json::from_str(&raw.1)?,
        ignored: serde_json::from_str(&raw.2)?,
        layout: decode(&raw.3)?,
        version: raw.4,
        epoch: raw.5,
    })
}

impl Project {
    fn fields(&self) -> &[Value] {
        self.layout["fields"].as_array().expect("validated fields")
    }
    fn scope(&self) -> String {
        crate::store::hash(
            json!([self.id, self.roots, self.ignored, self.layout["languages"]])
                .to_string()
                .as_bytes(),
        )
    }
    fn check(&self, p: &Value) -> Result<()> {
        if !p["projectVersion"].is_null() {
            ensure!(
                p["projectVersion"] == self.version && p["epoch"] == self.epoch,
                "Project changed. Review the current records and reopen Actions."
            );
        }
        if let Some(scope) = p["projectScope"].as_str() {
            ensure!(
                scope == self.scope(),
                "Project folders, exclusions or OCR settings changed. Start a new request."
            );
        }
        if let Some(grant) = p["projectGrant"].as_str() {
            ensure!(
                self.id == grant,
                "This server is not authorized for that project"
            );
            let root = Path::new(required(p, "origin")?);
            ensure!(
                self.roots
                    .iter()
                    .all(|r| r.starts_with(root) && r.canonicalize().ok().as_ref() == Some(r)),
                "Project folder outside the authorized root"
            );
        }
        Ok(())
    }
    fn allows(&self, path: &Path) -> bool {
        self.roots.iter().any(|r| {
            path.strip_prefix(r).is_ok_and(|rel| {
                !rel.as_os_str().is_empty()
                    && !rel.iter().any(|c| {
                        c.to_string_lossy().starts_with('.')
                            || c.to_string_lossy().starts_with("~$")
                    })
                    && !self.ignored.iter().any(|skip| {
                        rel.starts_with(skip) || rel.iter().any(|part| part == skip.as_str())
                    })
            })
        })
    }
    fn validate_path(&self, path: &Path) -> Result<()> {
        ensure!(
            self.allows(path) && path.canonicalize().ok().as_deref() == Some(path),
            "Source moved or outside this project"
        );
        Ok(())
    }
}
fn project(store: &Store, p: &Value) -> Result<Project> {
    let proj = load(&*store.db()?, required(p, "project")?)?;
    proj.check(p)?;
    Ok(proj)
}
pub(crate) fn roots(p: &Value) -> Result<Vec<PathBuf>> {
    let roots = strings(p, "roots")?;
    ensure!(
        (1..=12).contains(&roots.len()),
        "Choose one to twelve folders"
    );
    let mut result = Vec::<PathBuf>::new();
    for item in roots {
        let dir = Path::new(item)
            .canonicalize()
            .context("Folder is unavailable")?;
        ensure!(
            dir.is_dir() && dir.parent().is_some(),
            "Choose a folder below the filesystem root"
        );
        ensure!(
            result
                .iter()
                .all(|r| !dir.starts_with(r) && !r.starts_with(&dir)),
            "Choose distinct folders that do not overlap"
        );
        ensure!(dir.to_str().is_some(), "Use a UTF-8 folder path");
        result.push(dir);
    }
    Ok(result)
}
fn exclusions(p: &Value) -> Result<Vec<String>> {
    if p.get("ignored").is_none() {
        return Ok(vec![]);
    }
    let ignored = strings(p, "ignored")?;
    ensure!(ignored.len() <= 256, "Too many exclusions");
    ignored
        .into_iter()
        .map(|s| {
            let path = Path::new(s.trim());
            ensure!(
                path.components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
                    && !s.trim().is_empty(),
                "Exclude a name or relative path"
            );
            Ok(s.trim().to_owned())
        })
        .collect()
}
fn history(
    db: &Connection,
    project: &str,
    file: Option<&str>,
    field: Option<&str>,
    action: &str,
    detail: &Value,
) -> Result<()> {
    db.execute(
        "INSERT INTO project_history(project,file,field,action,detail,created) VALUES(?,?,?,?,?,?)",
        params![project, file, field, action, detail.to_string(), now()],
    )?;
    Ok(())
}
fn touch(db: &Connection, id: &str) -> Result<()> {
    db.execute("UPDATE projects SET epoch=epoch+1 WHERE id=?", [id])?;
    Ok(())
}
fn ready_by_kind(db: &Connection, id: &str) -> Result<Value> {
    let counts: String = db.query_row(
        "SELECT json_group_object(kind, n) FROM
        (SELECT kind, count(*) AS n FROM project_files
         WHERE project=? AND state='ready' GROUP BY kind ORDER BY kind)",
        [id],
        |row| row.get(0),
    )?;
    decode(&counts)
}
fn info(db: &Connection, id: &str) -> Result<Value> {
    let mut meta=db.query_row("SELECT name,state,progress,total,scanned,message,paused,version,epoch,
            (SELECT count(*) FROM project_files WHERE project=?1 AND state!='missing'),
            (SELECT count(*) FROM project_files WHERE project=?1 AND state IN ('error','conflict')),
            (SELECT count(*) FROM project_files WHERE project=?1 AND
                ((reviewed!=revision AND (reviewed!='' OR json_array_length(projects.layout,'$.fields')>0)) OR state!='ready' OR EXISTS(SELECT 1 FROM project_cells c WHERE c.file=project_files.id AND
                    (c.proposed IS NOT NULL OR (c.manual IS NULL AND c.accepted IS NOT NULL AND
                    (json_extract(c.accepted,'$.revision')!=project_files.revision OR json_extract(c.accepted,'$.superseded')=1)))))),
            (SELECT count(*) FROM project_plans WHERE project=?1),
            (SELECT count(*) FROM project_files f WHERE f.project=?1 AND f.state='ready' AND f.count>0 AND
                f.id NOT IN (SELECT json_extract(value,'$.lookup.file') FROM json_each(projects.layout,'$.fields') WHERE json_extract(value,'$.type')='link') AND
                (f.reviewed!=f.revision OR EXISTS(SELECT 1 FROM project_cells c WHERE c.file=f.id AND c.manual IS NULL AND c.accepted IS NOT NULL AND
                  (json_extract(c.accepted,'$.revision')!=f.revision OR json_extract(c.accepted,'$.superseded')=1))) AND
                NOT EXISTS(SELECT 1 FROM project_cells c WHERE c.file=f.id AND c.proposed IS NOT NULL))
       FROM projects WHERE id=?1",[id],|row|Ok(json!({"id":id,"name":row.get::<_,String>(0)?,"state":row.get::<_,String>(1)?,
           "progress":row.get::<_,i64>(2)?,"total":row.get::<_,i64>(3)?,"scanned":row.get::<_,i64>(4)?,
           "message":row.get::<_,Option<String>>(5)?,"paused":row.get::<_,bool>(6)?,"version":row.get::<_,i64>(7)?,
           "epoch":row.get::<_,i64>(8)?,"files":row.get::<_,i64>(9)?,"errors":row.get::<_,i64>(10)?,
           "review":row.get::<_,i64>(11)?,"plans":row.get::<_,i64>(12)?,"changed":row.get::<_,i64>(13)?
       }))).optional()?.context("Unknown project")?;
    meta["review"] = json!(meta["review"].as_i64().unwrap() + meta["plans"].as_i64().unwrap());
    Ok(meta)
}
fn list(db: &Connection) -> Result<Value> {
    let mut q = db.prepare("SELECT id FROM projects ORDER BY created,id")?;
    let ids = q
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let projects = ids
        .iter()
        .map(|id| info(db, id))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!(projects))
}
fn details(db: &Connection, id: &str) -> Result<Value> {
    let proj = load(db, id)?;
    let mut out = info(db, id)?;
    out["roots"] = json!(proj.roots);
    out["ignored"] = json!(proj.ignored);
    out["layout"] = proj.layout;
    out["pending"] = json!(crate::store::json_rows(
        db,
        "SELECT json_object('id',id,'kind',kind,'created',created,'title',json_extract(data,'$.title'),'documents',json_array_length(data,'$.files'),'runVersion',json_extract(data,'$.version')) FROM project_plans WHERE project=? ORDER BY created",
        [id]
    )?);
    Ok(out)
}
fn create(store: &Store, p: &Value) -> Result<Value> {
    let folders = roots(p)?;
    let exclude = exclusions(p)?;
    let name = title(required(p, "name")?)?;
    let id = uid();
    let layout = page::initial(store, p)?;
    let db = store.db()?;
    db.execute(
        "INSERT INTO projects(id,name,roots,ignored,layout,created) VALUES(?,?,?,?,?,?)",
        params![
            id,
            name,
            json!(folders).to_string(),
            json!(exclude).to_string(),
            layout.to_string(),
            now()
        ],
    )?;
    details(&db, &id)
}
fn configure(store: &Store, p: &Value, indexer: &Indexer) -> Result<Value> {
    let id = required(p, "project")?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let proj = load(&tx, id)?;
    ensure!(
        p["version"] == proj.version,
        "Conflict: project settings changed. Reload the project."
    );
    let mut next = proj.clone();
    if p.get("roots").is_some() {
        next.roots = roots(p)?
    }
    if p.get("ignored").is_some() {
        next.ignored = exclusions(p)?
    }
    let name = title(p["name"].as_str().unwrap_or(&proj.name))?;
    if let Some(langs) = p["languages"].as_str() {
        next.layout["languages"] =
            json!(crate::pdf::packs::validate_codes(store.home(), langs)?.comma);
    }
    let rebuild = next.layout["languages"] != proj.layout["languages"];
    let scope = next.ignored != proj.ignored || next.roots != proj.roots;
    let paths = crate::store::json_rows(
        &tx,
        "SELECT json_object('id',id,'path',path) FROM project_files WHERE project=?",
        [id],
    )?;
    for f in paths {
        if !next.allows(Path::new(required(&f, "path")?)) {
            tx.execute(
                "DELETE FROM project_files WHERE id=?",
                [required(&f, "id")?],
            )?;
        }
    }
    indexer.interrupt(id);
    tx.execute("UPDATE projects SET name=?,roots=?,ignored=?,layout=?,version=version+1,epoch=epoch+1,scan=max(scan,?),state=CASE WHEN paused=1 THEN 'paused' ELSE 'queued' END WHERE id=?",
        params![name,json!(next.roots).to_string(),json!(next.ignored).to_string(),next.layout.to_string(),if rebuild{2}else{1},id])?;
    if scope || rebuild {
        workflows::discard_pending(&tx, id)?;
        tx.execute("DELETE FROM project_plans WHERE project=?", [id])?;
        records::links(&tx, &next, None, None)?;
    }
    tx.commit()?;
    details(&db, id)
}

// Capture the register's transient search, file type and sort without
// persisting a second saved view or modifying the project's layout.
pub(crate) fn register_options(store: &Store, id: &str, options: &Value) -> Result<()> {
    if options.is_null() {
        return Ok(());
    }
    let fields = options.as_object().context("Invalid register filters")?;
    for (k, v) in fields {
        let valid = match k.as_str() {
            "filter" => v.as_str().is_some_and(|q| q.len() <= 4096),
            "kind" => matches!(
                v.as_str(),
                Some("csv" | "parquet" | "xlsx" | "docx" | "pdf" | "txt" | "md")
            ),
            "sort" => v.is_string(),
            "desc" => v.is_boolean(),
            _ => false,
        };
        ensure!(valid, "Invalid register filter");
    }
    if options["sort"].is_string() {
        let proj = project(store, &json!({"project":id}))?;
        page::view(&json!({"sort":options["sort"]}), proj.fields())?;
    }
    Ok(())
}

pub(crate) fn chart_source(store: &Store, s: &Value, refresh: bool) -> Result<Value> {
    let proj = project(store, &json!({"project":s["project"]}))?;
    if !refresh {
        if s["register"] == true {
            ensure!(
                s["epoch"] == proj.epoch,
                "Project changed. Review the latest data."
            );
        } else {
            proj.check(s)?;
        }
    }
    let view = if s["view"].is_null() {
        "all"
    } else {
        required(s, "view")?
    };
    let saved = array(&proj.layout, "views")?
        .iter()
        .find(|v| v["id"] == view);
    ensure!(view == "all" || saved.is_some(), "Unknown saved view");
    let mut result = json!({"register":true,"project":proj.id,"name":proj.name,"view":view,"projectVersion":proj.version,"epoch":proj.epoch});
    if let Some(view) = saved {
        result["viewName"] = view["name"].clone();
    }
    if !s["registerOptions"].is_null() {
        register_options(store, &proj.id, &s["registerOptions"])?;
        result["registerOptions"] = s["registerOptions"].clone();
    }
    Ok(result)
}

pub(crate) fn check_task(store: &Store, p: &Value, root: &Path) -> Result<Value> {
    let id = required(p, "project")?;
    let proj = project(
        store,
        &json!({"project":id,"projectGrant":id,"origin":root}),
    )?;
    ensure!(
        p["projectVersion"] == proj.version && p["epoch"] == proj.epoch,
        "Project changed. Review the current records and reopen Actions."
    );
    let mut out = json!({"project":proj.id, "projectVersion":proj.version, "epoch":proj.epoch});
    if let Some(view) = p["view"].as_str().filter(|s| *s != "all") {
        ensure!(
            array(&proj.layout, "views")?
                .iter()
                .any(|v| v["id"] == view),
            "Unknown saved view"
        );
        out["view"] = json!(view);
    }
    Ok(out)
}

pub fn check_access(store: &Store, p: &Value) -> Result<()> {
    project(store, p)?;
    Ok(())
}

struct ProjectIndex<'a> {
    store: &'a Store,
    scope: &'a Value,
}
impl Authorization for ProjectIndex<'_> {
    fn authorize(&self, session: &Session) -> Result<()> {
        self.store.authorize_request(self.scope, session)?;
        if self.scope["projectGrant"].is_string() {
            check_access(self.store, self.scope)?;
        }
        Ok(())
    }
}
impl Index for ProjectIndex<'_> {
    fn search(&self, session: &Session, query: &Value) -> Result<Value> {
        self.authorize(session)?;
        let mut scoped = self.scope.clone();
        for key in ["query", "kind", "limit", "offset", "file"] {
            scoped[key] = query[key].clone();
        }
        let result = index::search(self.store, &scoped)?;
        self.authorize(session)?;
        Ok(result)
    }
}
pub fn dispatch(store: &Store, indexer: &Indexer, p: &Value) -> Result<Value> {
    let action = required(p, "action")?;
    if !p["origin"].is_null() || !p["projectGrant"].is_null() || !p["share"].is_null() {
        ensure!(
            p["projectGrant"].is_string()
                && p["project"].is_string()
                && (matches!(
                    action,
                    "scope"
                        | "search"
                        | "records"
                        | "calculation"
                        | "passage"
                        | "query"
                        | "createView"
                        | "updatePage"
                ) || (p["share"].is_string()
                    && matches!(
                        action,
                        "layout" | "manual" | "workflows" | "workflow_preview" | "workflow_propose"
                    ))),
            "This operation requires the local workspace"
        );
        check_access(store, p)?;
    }
    match action {
        "list" => return list(&*store.db()?),
        "create" => return create(store, p),
        "search" => return ProjectIndex { store, scope: p }.search(&store.session(p)?, p),
        _ => {}
    }
    let proj = project(store, p)?;
    let id = &proj.id;
    match action{
        "scope"=>{
            let mut out=json!({"project":id,"name":proj.name,"version":proj.version,"epoch":proj.epoch,"readyByKind":ready_by_kind(&*store.db()?,id)?,"fields":proj.fields(),"views":proj.layout["views"]});
            if p["share"].is_string() {out["blocks"]=proj.layout["blocks"].clone();}
            Ok(out)
        },
        "info"=>info(&*store.db()?,id),
        "get"=>details(&*store.db()?,id),
        "index"|"resume"|"pause"=>{
            let db=store.db()?;
            let paused=action=="pause";
            let mode=if p["rebuild"]==true{2}else{1};
            db.execute("UPDATE projects SET paused=?1,scan=max(scan,?2),state=CASE WHEN ?1 THEN 'paused' ELSE 'queued' END WHERE id=?3",params![paused,mode,id])?;
            if paused{indexer.interrupt(id);}
            info(&db,id)
        }
        "remove"=>{
            ensure!(p["confirm"]==true,"Confirm removal of project metadata");
            let mut db=store.db()?;
            let tx=db.transaction()?;
            ensure!(!tx.query_row("SELECT EXISTS(SELECT 1 FROM jobs WHERE json_extract(request,'$.project')=? AND status IN ('running','waiting'))",[id],|r|r.get::<_,bool>(0))?,"Stop project jobs before removal");
            indexer.interrupt(id);
            tx.execute("DELETE FROM checkpoints WHERE job IN (SELECT id FROM jobs WHERE json_extract(request,'$.project')=?)",[id])?;
            tx.execute("DELETE FROM jobs WHERE json_extract(request,'$.project')=?",[id])?;
            tx.execute("DELETE FROM projects WHERE id=?",[id])?;
            tx.commit()?;
            Ok(json!({"removed":id}))
        }
        "configure"=>configure(store,p,indexer),
        "references"=>files::references(store,&proj),
        "addFile"=>files::add(store,&proj,p),
        "unlinkFile"=>files::unlink(store,&proj,p),
        "folder"=>files::folder(store,&proj,p),
        "passage"=>index::passage(store,&proj,p),
        "headers"=>index::headers(store,&proj,p),
        "tables"=>Ok(json!(crate::store::json_rows(&*store.db()?,
            "SELECT json_object('id',id,'path',path,'name',name,'kind',kind,'revision',revision)
             FROM project_files WHERE project=?1 AND kind IN ('csv','xlsx') AND state='ready' AND count>0
             AND (id=?2 OR instr(lower(path),lower(?3))>0)
             ORDER BY id=?2 DESC,name COLLATE NOCASE,path LIMIT 501",
            params![id,p["file"].as_str(),p["filter"].as_str().unwrap_or("")])?)),
        "layout"=>page::save(store,p),
        "workflow_defaults"=>workflows::defaults(&*store.db()?,&proj),
        "workflows" | "workflow_save" | "workflow_show" | "workflow_delete" | "workflow_preview" |
        "workflow_run" | "workflow_propose" | "workflow_review" | "workflow_apply" => workflows::handle(store, &proj, p),
        "plan"=>page::plan(&*store.db()?,&proj,required(p,"plan")?),
        "decide"=>page::decide(store,p),
        "createView"|"updatePage"=>page::propose(store,p),
        "records"=>records::read(store,&proj,p),
        "calculation"=>calculation::report(store,&proj,p),
        "chart"=>records::chart(store,&proj,p),
        "manual"=>records::manual(store,p),
        "review"=>records::review(store,p),
        "export"=>records::export(store,&proj,p),
        "query"=>crate::query::project(store,p,&tokio_util::sync::CancellationToken::new()),
        "history"=>Ok(json!(crate::store::json_rows(&*store.db()?,
            "SELECT json_object('seq',seq,'file',file,'field',field,'action',action,'detail',json(detail),'created',created)
             FROM project_history WHERE project=? AND (?2 IS NULL OR file=?2) AND (?3 IS NULL OR field=?3) ORDER BY seq DESC LIMIT ?4 OFFSET ?5",
             params![id,p["file"].as_str(),p["field"].as_str(),p["limit"].as_u64().unwrap_or(100).clamp(1,500) as i64,p["offset"].as_i64().unwrap_or(0)])?)),
        _=>bail!("Unknown project operation")
    }
}
pub(crate) fn table(store: &Store, p: &Value) -> Result<(Vec<String>, Vec<Vec<Value>>)> {
    let proj = project(store, p)?;
    if p["register"] == true && p["registerOptions"].is_object() {
        let mut params = p.clone();
        let options = &p["registerOptions"];
        params["filter"] = options["filter"].clone();
        params["kind"] = options["kind"].clone();
        if options["sort"].is_string() {
            let mut view = records::view(&proj, p)?;
            view["sort"] = options["sort"].clone();
            view["desc"] = json!(options["desc"] == true);
            params["view"] = view;
        }
        return records::table(store, &proj, &params, false);
    }
    records::table(store, &proj, p, false)
}

#[cfg(test)]
mod tests;

pub(crate) fn validate_record(store: &Store, t: &Value) -> Result<()> {
    let proj = project(store, &json!({"project":t["id"]}))?;
    ensure!(
        proj.epoch == t["epoch"],
        "Register changed. Open the calculation again."
    );
    let file = required(t, "file")?;
    index::current(store, &proj, file, required(t, "revision")?)?;
    if let Some(field) = t["field"].as_str() {
        records::get_field(&proj, field)?;
        if t["run"].is_string() {
            let row = records::read(store, &proj, &json!({"file":file}))?;
            let proposal = &row["items"][0]["cells"][field]["proposed"];
            ensure!(
                proposal["run"] == t["run"] && proposal["state"] != "unsupported",
                "This review has changed"
            );
        }
    }
    Ok(())
}
