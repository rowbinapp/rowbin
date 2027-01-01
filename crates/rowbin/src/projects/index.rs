//! One low-priority scanner per profile. Periodic metadata reconciliation
//! catches changes made while the service was stopped, including renames.
//! Only changed files are parsed. No model participates in indexing.
use super::*;
use crate::formats::{self, sections, table};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

type Active = Option<(String, CancellationToken)>;
#[derive(Default, Clone)]
pub struct Indexer(Arc<Mutex<Active>>);
impl Indexer {
    pub fn watch(&self, store: Store) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                let worker = this.clone();
                let s = store.clone();
                let work = tokio::task::spawn_blocking(move || worker.next(&s)).await;
                match work {
                    Ok(Ok(true)) => continue,
                    Ok(Err(err)) => eprintln!("Index: {err:#}"),
                    Err(err) => eprintln!("Index worker: {err}"),
                    _ => {}
                }
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
        });
    }
    pub fn active(&self) -> bool {
        self.0.lock().is_ok_and(|g| g.is_some())
    }
    pub fn interrupt(&self, project: &str) {
        if let Ok(guard) = self.0.lock()
            && let Some((id, token)) = &*guard
            && id == project
        {
            token.cancel();
        }
    }
    pub(super) fn next(&self, store: &Store) -> Result<bool> {
        let stop = CancellationToken::new();
        let (project, mode) = {
            let db = store.db()?;
            let row:Option<(String,i64)>=db.query_row(
                "SELECT id,scan FROM projects WHERE paused=0 AND (scan>0 OR scanned<?) ORDER BY scan DESC,scanned LIMIT 1",
                [now()-8000],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            let Some((id, mode)) = row else {
                return Ok(false);
            };
            let project = load(&db, &id)?;
            *self
                .0
                .lock()
                .map_err(|_| anyhow::anyhow!("Index worker unavailable"))? =
                Some((id.clone(), stop.clone()));
            db.execute("UPDATE projects SET scan=0,state=CASE WHEN ?2=0 THEN state ELSE 'indexing' END,progress=CASE WHEN ?2=0 THEN progress ELSE 0 END,message=CASE WHEN ?2=0 THEN message END WHERE id=?1",params![id,mode])?;
            (project, mode)
        };
        let result = scan(store, &project, mode, &stop);
        let db = store.db()?;
        if let Ok(mut worker) = self.0.lock() {
            *worker = None
        }
        if stop.is_cancelled() {
            if mode == 2 {
                db.execute("UPDATE projects SET scan=2 WHERE id=?", [&project.id])?;
            }
        } else {
            let message = result.err().map(|e| limited(&format!("{e:#}"), 800));
            db.execute("UPDATE projects SET scanned=?,state=CASE WHEN paused=1 THEN 'paused' WHEN scan>0 THEN 'queued' WHEN ?2 IS NULL THEN 'ready' ELSE 'error' END,message=?2,progress=total WHERE id=?3",params![now(),message,project.id])?;
        }
        Ok(true)
    }
}

#[derive(Clone)]
struct FileStamp {
    key: String,
    identity: String,
}
fn stamp(store: &Store, path: &Path) -> Result<FileStamp> {
    let extra = head_stamp(&*store.db()?, path)?;
    file_stamp(path, &extra)
}
fn head_stamp(db: &Connection, path: &Path) -> Result<String> {
    Ok(db.query_row(
        "SELECT coalesce((SELECT id FROM local_heads WHERE path=?1),'')||':'||coalesce((SELECT updated FROM drafts WHERE path=?1),0)",
        [path.to_str().context("Expected UTF-8 path")?],|r|r.get(0))?)
}
fn file_stamp(path: &Path, extra: &str) -> Result<FileStamp> {
    #[cfg(windows)]
    {
        let f = crate::windows::open(path, false)?;
        let info = crate::windows::identity(&f)?;
        let identity = format!("{}:{}", info.volume, info.index);
        let key = format!(
            "{identity}:{}:{}:{}:{extra}",
            f.metadata()?.len(),
            info.write,
            info.change
        );
        Ok(FileStamp { key, identity })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let f = path.symlink_metadata()?;
        ensure!(f.is_file(), "Expected a regular file");
        let identity = format!("{}:{}", f.dev(), f.ino());
        let key = format!(
            "{}:{}:{}:{}:{}:{}:{}",
            identity,
            f.len(),
            f.mtime(),
            f.mtime_nsec(),
            f.ctime(),
            f.ctime_nsec(),
            extra
        );
        Ok(FileStamp { key, identity })
    }
}
struct Source {
    path: PathBuf,
    key: String,
    extra: String,
}
impl Source {
    fn load(db: &Connection, proj: &Project, id: &str, revision: &str) -> Result<Self> {
        let (path,key):(String,String)=db.query_row(
            "SELECT path,stamp FROM project_files WHERE id=? AND project=? AND revision=? AND state='ready'",
            params![id,proj.id,revision],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("Source changed. Refresh the project.")?;
        let path = PathBuf::from(path);
        let extra = head_stamp(db, &path)?;
        Ok(Self { path, key, extra })
    }
    fn check(self, proj: &Project) -> Result<PathBuf> {
        proj.validate_path(&self.path)?;
        ensure!(
            file_stamp(&self.path, &self.extra)?.key == self.key,
            "Source changed. Wait for the project to refresh."
        );
        Ok(self.path)
    }
}
pub(super) fn current(store: &Store, proj: &Project, id: &str, revision: &str) -> Result<PathBuf> {
    let source = Source::load(&*store.db()?, proj, id, revision)?;
    source.check(proj)
}
pub(super) fn check_source(
    db: &Connection,
    proj: &Project,
    id: &str,
    revision: &str,
) -> Result<()> {
    Source::load(db, proj, id, revision)?.check(proj)?;
    Ok(())
}
/// Recheck a linked spreadsheet while the decision is being committed, so
/// a refresh cannot swap out the evidence between validation and approval.
pub(super) fn check_link(db: &Connection, proj: &Project, suggestion: &Value) -> Result<()> {
    if let Some(source) = suggestion["source"].as_str() {
        let evidence = &suggestion["evidence"];
        let revision = required(evidence, "revision")?;
        ensure!(
            evidence["file"] == source && suggestion["sourceRevision"] == revision,
            "Spreadsheet reference changed"
        );
        Source::load(db, proj, source, revision)?
            .check(proj)
            .context("Linked sheet changed. Refresh the project.")?;
    }
    Ok(())
}

fn collect(proj: &Project, stop: &CancellationToken) -> Result<Vec<PathBuf>> {
    let mut pending = proj.roots.clone();
    let mut files = Vec::new();
    while let Some(dir) = pending.pop() {
        ensure!(!stop.is_cancelled(), "Index paused");
        ensure!(
            dir.canonicalize().ok().as_ref() == Some(&dir),
            "Project folder is unavailable or moved: {}",
            dir.display()
        );
        for entry in fs::read_dir(&dir).with_context(|| format!("Cannot scan {}", dir.display()))? {
            ensure!(!stop.is_cancelled(), "Index paused");
            let item = entry?;
            let path = item.path();
            if path.to_str().is_none() || !proj.allows(&path) {
                continue;
            }
            let ty = item.file_type()?;
            if ty.is_dir() {
                if !matches!(item.file_name().to_str(), Some("node_modules" | "__MACOSX"))
                    && !matches!(
                        path.extension().and_then(|v| v.to_str()),
                        Some("app" | "bundle" | "photoslibrary")
                    )
                {
                    pending.push(path)
                }
            } else if ty.is_file() && formats::kind(&path).is_ok() {
                files.push(path);
                ensure!(
                    files.len() <= 50000,
                    "Choose a smaller project or exclude folders (50,000 files maximum)"
                );
            }
        }
    }
    files.sort();
    Ok(files)
}
struct Known {
    id: String,
    stamp: String,
    identity: String,
    state: String,
}
fn scan(store: &Store, proj: &Project, mode: i64, stop: &CancellationToken) -> Result<()> {
    // A folder snapshot taken before a Rowbin move can no longer be
    // matched by path. Discard it before it can reassign the old record.
    let cursor = |db: &Connection| {
        db.query_row("SELECT coalesce(max(seq),0) FROM file_moves", [], |row| {
            row.get::<_, i64>(0)
        })
    };
    let before = cursor(&*store.db()?)?;
    let changed_location = |db: &Connection| -> Result<bool> {
        if cursor(db)? == before {
            return Ok(false);
        }
        db.execute(
            "UPDATE projects SET scan=max(scan,?1) WHERE id=?2",
            params![mode.max(1), proj.id],
        )?;
        Ok(true)
    };
    let paths = collect(proj, stop)?;
    let mut known = {
        let db = store.db()?;
        if changed_location(&db)? {
            return Ok(());
        }
        let mut q =
            db.prepare("SELECT id,path,stamp,identity,state FROM project_files WHERE project=?")?;
        q.query_map([&proj.id], |r| {
            Ok((
                PathBuf::from(r.get::<_, String>(1)?),
                Known {
                    id: r.get(0)?,
                    stamp: r.get(2)?,
                    identity: r.get(3)?,
                    state: r.get(4)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?
    };
    let mut removed = HashMap::new();
    for (old, item) in &known {
        if item.state != "missing" && paths.binary_search(old).is_err() {
            removed.insert(item.identity.clone(), old.clone());
        }
    }
    let mut changed = vec![];
    for path in &paths {
        ensure!(!stop.is_cancelled(), "Index paused");
        let stamp = stamp(store, path)?;
        if let Some(entry) = known.get(path)
            && mode != 2
            && entry.stamp == stamp.key
            && entry.state != "missing"
            && (mode == 0 || entry.state == "ready")
        {
            continue;
        }
        let old = known.get(path).map(|f| f.id.clone()).or_else(|| {
            removed
                .remove(&stamp.identity)
                .and_then(|p| known.remove(&p).map(|f| f.id))
        });
        changed.push((old.unwrap_or_else(uid), path, stamp));
    }
    if !changed.is_empty() || mode > 0 {
        store.db()?.execute(
            "UPDATE projects SET state='indexing',total=?,progress=0 WHERE id=? AND paused=0",
            params![changed.len() as i64, proj.id],
        )?;
    }
    for (i, (file, path, key)) in changed.into_iter().enumerate() {
        ensure!(!stop.is_cancelled(), "Index paused");
        let outcome = read(store, proj, path, stop);
        if stop.is_cancelled() {
            bail!("Index paused")
        }
        if !stamp(store, path).is_ok_and(|new| new.key == key.key) {
            continue;
        }
        let mut db = store.db()?;
        if changed_location(&db)? {
            return Ok(());
        }
        let tx = db.transaction()?;
        if stop.is_cancelled() {
            bail!("Index paused")
        }
        let (rev, state, error, parts) = match outcome {
            Ok((rev, parts)) => (rev, "ready", None, parts),
            Err(err) => {
                let why = limited(&format!("{err:#}"), 512);
                let state = if why.starts_with("Save") || why.starts_with("Resolve") {
                    "conflict"
                } else {
                    "error"
                };
                (String::new(), state, Some(why), vec![])
            }
        };
        let name = path.file_name().unwrap().to_string_lossy();
        let as_text = path.to_str().unwrap();
        tx.execute("INSERT INTO project_files(id,project,path,name,kind,identity,stamp,revision,state,error,count,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,name=excluded.name,kind=excluded.kind,
        identity=excluded.identity,stamp=excluded.stamp,revision=excluded.revision,state=excluded.state,error=excluded.error,count=excluded.count,updated=excluded.updated",
          params![file,proj.id,as_text,name,formats::kind(path)?,key.identity,key.key,rev,state,error,parts.len() as i64,now()])?;
        tx.execute("DELETE FROM passages WHERE file=?", [&file])?;
        if state == "ready" {
            tx.execute("UPDATE project_cells SET proposed=NULL WHERE file=? AND json_extract(proposed,'$.revision')!=?",params![file,rev])?;
        }
        {
            let mut add=tx.prepare("INSERT INTO passages(file,part,location,sheet,method,confidence,body,cells) VALUES(?,?,?,?,?,?,?,?)")?;
            for part in parts {
                ensure!(!stop.is_cancelled(), "Index paused");
                add.execute(params![
                    file,
                    part.n as i64,
                    part.location,
                    part.sheet,
                    part.method,
                    part.confidence,
                    part.body,
                    part.cells
                ])?;
            }
        }
        let active = load(&tx, &proj.id)?;
        records::links(&tx, &active, Some(&file), Some(&file))?;
        tx.execute(
            "UPDATE projects SET epoch=epoch+1,progress=? WHERE id=?",
            params![i as i64 + 1, proj.id],
        )?;
        tx.commit()?;
    }
    for (path, file) in known {
        if file.state == "missing" || paths.binary_search(&path).is_ok() {
            continue;
        }
        let mut db = store.db()?;
        if changed_location(&db)? {
            return Ok(());
        }
        let tx = db.transaction()?;
        ensure!(!stop.is_cancelled(), "Index paused");
        tx.execute("UPDATE project_files SET state='missing',count=0,error='File moved or deleted' WHERE id=?",[&file.id])?;
        tx.execute("DELETE FROM passages WHERE file=?", [&file.id])?;
        tx.execute(
            "UPDATE project_cells SET proposed=NULL WHERE file=?",
            [&file.id],
        )?;
        records::links(&tx, &load(&tx, &proj.id)?, Some(&file.id), Some(&file.id))?;
        touch(&tx, &proj.id)?;
        tx.commit()?;
    }
    Ok(())
}

struct Passage {
    n: usize,
    location: String,
    sheet: String,
    method: String,
    confidence: Option<f32>,
    body: String,
    cells: Option<String>,
}
fn read(
    store: &Store,
    proj: &Project,
    path: &Path,
    stop: &CancellationToken,
) -> Result<(String, Vec<Passage>)> {
    proj.validate_path(path)?;
    let doc = store.snapshot_with(path, stop)?;
    // Dataset rows stay in the file. Do not duplicate them in workspace FTS.
    if doc.dataset.is_some() {
        return Ok((doc.rev, vec![]));
    }
    ensure!(!doc.conflict, "Resolve the external change before indexing");
    ensure!(!doc.dirty, "Save the pending draft to update this project");
    let mut parts = vec![];
    let mut bytes = 0usize;
    let mut add = |part: Passage| -> Result<()> {
        ensure!(!stop.is_cancelled(), "Index paused");
        bytes += part.body.len() + part.cells.as_ref().map_or(0, String::len);
        ensure!(
            parts.len() < 200000 && bytes <= 64 * 1024 * 1024,
            "File exceeds the project index limit (200,000 sections or 64 MiB of extracted data)"
        );
        if !part.body.trim().is_empty() {
            parts.push(part)
        }
        Ok(())
    };
    if let Some(pdf) = &doc.pdf {
        let settings = if proj.layout["languages"].is_string() {
            json!({"languages":proj.layout["languages"]})
        } else {
            json!({})
        };
        for n in 1..=pdf.len() {
            ensure!(!stop.is_cancelled(), "Index paused");
            let page = pdf.page(n, &settings, stop)?;
            add(Passage {
                n,
                location: format!("Page {n}"),
                sheet: String::new(),
                method: page.method,
                confidence: page.confidence,
                body: page.text,
                cells: None,
            })?;
        }
        pdf.check()?;
    } else if matches!(doc.kind, "csv" | "xlsx") {
        let first = table::read(doc.kind, &doc.bytes, &Value::Null)?;
        let mut sheets = first
            .names
            .iter()
            .filter(|s| **s != first.sheet)
            .cloned()
            .collect::<Vec<_>>();
        let mut t = first;
        loop {
            for (i, row) in t.rows.iter().enumerate() {
                let n = t.first_row + i + 1;
                let body = row
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| !s.trim().is_empty())
                    .map(|(j, s)| format!("{} = {}", formats::address(n - 1, t.first_col + j), s))
                    .collect::<Vec<_>>()
                    .join("  ");
                let location = format!(
                    "{}Row {n}",
                    if t.sheet.is_empty() {
                        String::new()
                    } else {
                        format!("{} · ", t.sheet)
                    }
                );
                add(Passage {
                    n,
                    location,
                    sheet: t.sheet.clone(),
                    method: "cells".into(),
                    confidence: None,
                    body,
                    cells: Some(serde_json::to_string(row)?),
                })?;
            }
            let Some(name) = sheets.pop() else { break };
            t = table::read(doc.kind, &doc.bytes, &json!({"sheet":name}))?;
        }
    } else {
        let mut error = Ok(());
        sections::visit(doc.kind, &doc.bytes, &Value::Null, |n, s| {
            if error.is_err() || s.trim().is_empty() {
                return;
            }
            let label = match doc.kind {
                "docx" => "Paragraph",
                "md" if s.trim_start().starts_with('#') => "Heading · line",
                _ => "Line",
            };
            error = add(Passage {
                n,
                location: format!("{label} {n}"),
                sheet: String::new(),
                method: "text".into(),
                confidence: None,
                body: s.to_owned(),
                cells: None,
            });
        })?;
        error?;
    }
    Ok((doc.rev, parts))
}

/// SQLite reports match positions in characters. Use the same row formatting
/// as the index so a match in column B does not jump to the first cell.
fn matched_cell(db: &Connection, row_id: i64, expr: &str, row: usize) -> Result<Option<String>> {
    let (offset, raw): (i64, String) = db.query_row(
        "SELECT instr(highlight(passage_fts,0,char(1),char(2)),char(1)),a.cells
        FROM passage_fts JOIN passages a ON a.id=passage_fts.rowid
        WHERE passage_fts.rowid=? AND passage_fts MATCH ?",
        params![row_id, expr],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let offset = usize::try_from(offset)?;
    if offset == 0 || row == 0 {
        return Ok(None);
    }
    let mut start = 1;
    let cells: Vec<String> = serde_json::from_str(&raw)?;
    for (col, cell) in cells
        .into_iter()
        .enumerate()
        .filter(|(_, v)| !v.trim().is_empty())
    {
        let address = formats::address(row - 1, col);
        let end = start + address.len() + 3 + cell.chars().count();
        if (start..end).contains(&offset) {
            return Ok(Some(address));
        }
        start = end + 2;
    }
    Ok(None)
}

// Parameterize MATCH as a literal query. Operators supplied in user text
// must not accidentally change search scope or produce invalid FTS syntax.
pub(super) fn search(store: &Store, p: &Value) -> Result<Value> {
    let scope = p["project"].as_str();
    if scope.is_some() {
        project(store, p)?;
    }
    let q = required(p, "query")?.trim();
    ensure!(
        !q.is_empty() && q.len() <= 512,
        "Enter 1 to 512 search characters"
    );
    let limit = p["limit"].as_u64().unwrap_or(40).clamp(1, 200);
    let offset = p["offset"].as_u64().unwrap_or(0).min(1000000);
    let kind = p["kind"].as_str();
    let literal = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let expr = if q.starts_with('"') && q.ends_with('"') && q.len() > 2 {
        literal(q.trim_matches('"'))
    } else {
        q.split_whitespace()
            .filter(|s| s.chars().any(char::is_alphanumeric))
            .take(24)
            .map(|s| format!("{}*", literal(s)))
            .collect::<Vec<_>>()
            .join(" AND ")
    };
    let hits = {
        let db = store.db()?;
        let mut hits=crate::store::json_rows(&db,
        "WITH hits AS (
          SELECT id AS file,NULL AS passage,0 AS part,'Document' AS location,'' AS sheet,'name' AS method,NULL AS confidence,name AS excerpt,-1.0e10 AS weight
          FROM project_files WHERE state='ready' AND instr(lower(name),lower(?1))>0
          UNION ALL
          SELECT a.file,a.id,a.part,a.location,a.sheet,a.method,a.confidence,snippet(passage_fts,0,'','',' … ',24),bm25(passage_fts)
          FROM passage_fts JOIN passages a ON a.id=passage_fts.rowid WHERE passage_fts MATCH ?2 AND ?8)
        SELECT json_object('project',p.id,'projectName',p.name,'file',f.id,'name',f.name,'path',f.path,'revision',f.revision,
          'kind',f.kind,'passage',h.passage,'part',h.part,'location',h.location,'sheet',h.sheet,'method',h.method,'confidence',h.confidence,'quote',substr(h.excerpt,1,1400))
        FROM hits h JOIN project_files f ON f.id=h.file JOIN projects p ON p.id=f.project
        WHERE (?3 IS NULL OR f.project=?3) AND (?4 IS NULL OR f.kind=?4) AND f.state='ready'
        AND (?5 IS NULL OR f.id=?5)
        ORDER BY h.weight,f.name,h.part LIMIT ?6 OFFSET ?7",
        params![q,if expr.is_empty(){"\"\""}else{&expr},scope,kind,p["file"].as_str(),limit as i64,offset as i64,q.chars().any(char::is_alphanumeric)])?;
        for hit in &mut hits {
            let row_id = hit
                .as_object_mut()
                .unwrap()
                .remove("passage")
                .and_then(|v| v.as_i64());
            if let Some(row_id) = row_id
                && hit["method"] == "cells"
                && let Some(addr) = matched_cell(
                    &db,
                    row_id,
                    &expr,
                    hit["part"].as_u64().unwrap_or(0) as usize,
                )?
            {
                hit["cell"] = json!(addr);
            }
        }
        hits
    };
    let mut items = vec![];
    let mut checked = HashMap::new();
    for entry in hits {
        let id = required(&entry, "file")?;
        if !checked.contains_key(id) {
            let proj = load(&*store.db()?, required(&entry, "project")?)?;
            proj.check(p)?;
            checked.insert(
                id.to_owned(),
                current(store, &proj, id, required(&entry, "revision")?).is_ok(),
            );
        }
        if checked.get(id) == Some(&true) {
            items.push(entry)
        }
    }
    Ok(json!({"items":items,"offset":offset}))
}
pub(super) fn passage(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let id = required(p, "file")?;
    let path = current(store, proj, id, required(p, "revision")?)?;
    let number = p["part"].as_u64().context("Choose a passage")?;
    let sheet = p["sheet"].as_str().unwrap_or("");
    let (label,body,method,confidence):(String,String,String,Option<f32>)=store.db()?.query_row(
        "SELECT a.location,substr(a.body,1,200000),a.method,a.confidence FROM passages a
        JOIN project_files f ON f.id=a.file WHERE f.project=? AND f.revision=? AND f.state='ready' AND a.file=? AND a.sheet=? AND a.part=?",
        params![proj.id,required(p,"revision")?,id,sheet,i64::try_from(number)?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?.context("Unknown passage")?;
    Ok(
        json!({"file":id,"revision":p["revision"],"path":path,"name":path.file_name().unwrap().to_string_lossy(),"kind":crate::formats::kind(&path)?,
        "part":number,"sheet":sheet,"location":label,"method":method,"confidence":confidence,"body":body}),
    )
}
pub(super) fn headers(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let id = required(p, "file")?;
    current(store, proj, id, required(p, "revision")?)?;
    Ok(json!(crate::store::json_rows(
        &*store.db()?,
        "SELECT json_object('sheet',a.sheet,'columns',json(a.cells)) FROM passages a JOIN project_files f ON f.id=a.file
        WHERE f.project=? AND f.revision=? AND f.state='ready' AND a.file=? AND a.part=1 AND a.method='cells' ORDER BY a.id",
        params![proj.id,required(p,"revision")?,id]
    )?))
}
