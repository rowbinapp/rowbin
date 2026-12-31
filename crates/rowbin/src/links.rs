//! A link is a local bookmark, never an RPC request. The full URL must match
//! a generated route. Only typed, verified navigation metadata goes to the UI.
use crate::{
    formats::{self, table},
    projects, sharing,
    store::{Store, canonical, required, uid},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS bookmarks(
          url TEXT PRIMARY KEY, target TEXT NOT NULL, owner TEXT NOT NULL, UNIQUE(target,owner));
    ",
    )?;
    Ok(())
}

pub fn document(store: &Store, path: &Path) -> Result<String> {
    document_id(&*store.db()?, path)
}

pub(crate) fn document_id(db: &Connection, path: &Path) -> Result<String> {
    let path = path.to_string_lossy();
    db.execute(
        "INSERT OR IGNORE INTO documents(id,path) VALUES(?,?)",
        params![uid(), path],
    )?;
    Ok(
        db.query_row("SELECT id FROM documents WHERE path=?", [path], |r| {
            r.get(0)
        })?,
    )
}
/// A revision identifies content. An ID also distinguishes two documents
/// with identical bytes occupying the same name at different times.
pub(crate) fn check_document(db: &Connection, path: &Path, id: &str) -> Result<()> {
    let valid: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM documents WHERE id=? AND path=?)",
        params![id, path.to_str()],
        |r| r.get(0),
    )?;
    ensure!(
        valid,
        "Conflict: file moved or replaced. Check its current location."
    );
    Ok(())
}

pub fn path(store: &Store, id: &str) -> Result<PathBuf> {
    let name: String = store
        .db()?
        .query_row("SELECT path FROM documents WHERE id=?", [id], |r| r.get(0))
        .optional()?
        .context("Document unavailable. Reopen it from the file explorer.")?;
    Ok(name.into())
}

// Always derive this from the broker's request, not the source descriptor.
pub fn owner(p: &Value) -> Value {
    json!({"origin":p["origin"],"projectGrant":p["projectGrant"],"share":p["share"],"shareVersion":p["shareVersion"]})
}
pub fn check_scope(store: &Store, p: &Value) -> Result<()> {
    if let Some(id) = p["share"].as_str() {
        let g = sharing::grant(store, id)?;
        ensure!(
            g["version"] == p["shareVersion"] && g["root"] == p["origin"],
            "Connection changed. Ask for a new link."
        );
    }
    Ok(())
}
pub fn file_access(store: &Store, p: &Value, path: &Path) -> Result<()> {
    check_scope(store, p)?;
    ensure!(canonical(path)? == path, "File location changed");
    if let Some(root) = p["origin"].as_str() {
        let root = Path::new(root);
        let name = path
            .strip_prefix(root)
            .ok()
            .and_then(Path::to_str)
            .context("Outside the workspace")?;
        ensure!(
            p["projectGrant"].is_null() && sharing::files::scoped(root, name)? == path,
            "Outside the file share"
        );
        // Resolving a path under the root alone also succeeds for a missing
        // leaf. Don't give an agent cached data from an inaccessible file.
        crate::store::open_regular(path).context("Source file unavailable")?;
        if let Some(id) = p["share"].as_str() {
            ensure!(
                sharing::allowed(&sharing::grant(store, id)?, "inspect"),
                "Read access denied"
            );
        }
    }
    Ok(())
}
pub fn project_access(store: &Store, p: &Value, id: &str) -> Result<()> {
    check_scope(store, p)?;
    if let Some(share) = p["share"].as_str() {
        let g = sharing::grant(store, share)?;
        ensure!(
            sharing::allowed(&g, "project")
                && g["projects"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == id)),
            "Project not shared"
        );
    } else if p["origin"].is_string() {
        ensure!(p["projectGrant"] == id, "Outside the project share");
    }
    projects::check_access(
        store,
        &json!({"project":id,"origin":p["origin"],"projectGrant":p["origin"].as_str().map(|_|id)}),
    )
}

fn clean(v: &mut Value) {
    v.as_object_mut()
        .expect("typed bookmark")
        .retain(|_, v| !v.is_null());
}
fn file_target(store: &Store, p: &Value) -> Result<Value> {
    let file = crate::store::request_path(p)?;
    file_access(store, p, &file)?;
    let s = store.snapshot(&file)?;
    ensure!(
        !s.conflict && (p["revision"].is_null() || p["revision"] == s.rev),
        "Source changed. Open the current file to make a new link."
    );
    let mut t = json!({"kind":"file","fileId":document(store,&file)?});
    let n = |k: &str| {
        p[k].as_u64()
            .filter(|&v| v > 0)
            .context("Choose a valid source position")
    };
    for key in ["sheet", "range", "selection"] {
        ensure!(
            p[key].is_null() || p[key].as_str().is_some_and(|s| !s.is_empty()),
            "Invalid {key}"
        );
    }
    ensure!(
        p["sheet"].is_null() || s.kind == "xlsx",
        "Choose a workbook"
    );
    ensure!(
        p["page"].is_null() || s.kind == "pdf",
        "Only PDFs have page links"
    );
    ensure!(
        p["paragraph"].is_null() || s.kind == "docx",
        "Choose a document paragraph"
    );
    ensure!(
        p["line"].is_null() || matches!(s.kind, "md" | "txt"),
        "Choose a text line"
    );
    match s.kind {
        _ if s.dataset.is_some() => ensure!(
            p["range"].is_null() && p["selection"].is_null(),
            "Link to the dataset without a cell range"
        ),
        "csv" | "xlsx" => {
            ensure!(p["selection"].is_null(), "Choose a cell range");
            if let Some(raw) = p["range"].as_str() {
                let area = table::range(raw)?;
                ensure!(
                    area.start.row <= area.end.row
                        && area.start.col <= area.end.col
                        && area.end.row < 1_048_576
                        && area.end.col < 16_384,
                    "Invalid cell range"
                );
                if s.kind == "csv" {
                    let values = table::csv_rows(&s.bytes, table::delimiter(&s.bytes))?;
                    ensure!(
                        (area.end.row as usize) < values.len()
                            && values.iter().any(|row| row.len() > area.end.col as usize),
                        "Selection outside the table"
                    );
                }
                let a1 = |cell: betteroffice_xlsx::CellRef| {
                    betteroffice_xlsx::CellRef::new(cell.row, cell.col).to_a1()
                };
                let start = a1(area.start);
                let end = a1(area.end);
                t["range"] = json!(if start == end {
                    start
                } else {
                    format!("{start}:{end}")
                });
            }
            if s.kind == "xlsx" && (p["sheet"].is_string() || p["range"].is_string()) {
                let book = betteroffice_xlsx::Workbook::open_for_read(&s.bytes)?;
                let sheet = table::sheet_id(&book, p["sheet"].as_str())?;
                t["sheet"] = json!(book.sheet(sheet)?.name);
            }
        }
        "pdf" => {
            if !p["page"].is_null() || !p["range"].is_null() {
                let page = if !p["page"].is_null() {
                    n("page")?
                } else {
                    *s.pdf.as_ref().unwrap().range(p)?.start() as u64
                };
                ensure!(
                    page <= s.pdf.as_ref().unwrap().len() as u64,
                    "Page unavailable"
                );
                t["page"] = json!(page);
            }
        }
        _ => {
            if let Some(excerpt) = p["selection"].as_str() {
                sharing::task::locate_text(&s, p, excerpt, &mut t)?;
            } else {
                let key = if s.kind == "docx" {
                    "paragraph"
                } else {
                    "line"
                };
                if !p[key].is_null() || !p["range"].is_null() {
                    let range = if let Some(r) = p["range"].as_str() {
                        r.to_owned()
                    } else {
                        n(key)?.to_string()
                    };
                    let mut first = None;
                    let mut last = 0;
                    formats::sections::visit(s.kind, &s.bytes, &json!({"range":range}), |i, _| {
                        first.get_or_insert(i);
                        last = i;
                    })?;
                    let start = first.context("Location unavailable")?;
                    ensure!(
                        range == start.to_string() || range == format!("{start}:{last}"),
                        "Location unavailable"
                    );
                    t["range"] = json!(range);
                    t["unit"] = json!(key);
                }
            }
        }
    }
    if t["range"].is_string() || t["page"].is_number() || t["sheet"].is_string() {
        t["revision"] = json!(s.rev);
    }
    Ok(t)
}

fn validate(store: &Store, p: &Value, t: &Value) -> Result<()> {
    check_scope(store, p)?;
    let id = t["id"].as_str().unwrap_or("");
    match required(t, "kind")? {
        "file" => {
            let file = path(store, required(t, "fileId")?)?;
            file_access(store, p, &file)?;
            let snap = store.snapshot(&file)?;
            ensure!(
                !snap.conflict && (t["revision"].is_null() || t["revision"] == snap.rev),
                "The linked selection changed. Open the latest file from the explorer."
            );
        }
        "record" => {
            project_access(store, p, id)?;
            projects::validate_record(store, t)?;
        }
        "project" => {
            project_access(store, p, id)?;
            projects::register_options(store, id, &t["registerOptions"])?;
            if let Some(view) = t["view"].as_str().filter(|v| *v != "all") {
                let ok:bool=store.db()?.query_row("SELECT EXISTS(SELECT 1 FROM projects, json_each(projects.layout,'$.views') v WHERE projects.id=? AND json_extract(v.value,'$.id')=?)",params![id,view],|r|r.get(0))?;
                ensure!(ok, "Saved view unavailable");
            }
        }
        "chart" => crate::charts::can_open(store, p, id)?,
        "changeset" => crate::files::changesets::check_link(store, p, id)?,
        "activity" | "review" => {
            let job: Option<String> = store
                .db()?
                .query_row("SELECT request FROM jobs WHERE id=?", [id], |r| r.get(0))
                .optional()?;
            if let Some(raw) = job {
                let req: Value = serde_json::from_str(&raw)?;
                if p["origin"].is_string() {
                    ensure!(
                        p["origin"] == req["origin"]
                            && p["share"] == req["share"]
                            && p["shareVersion"] == req["shareVersion"]
                            && p["projectGrant"] == req["projectGrant"],
                        "Unavailable request"
                    );
                    if let Some(project) = req["project"].as_str() {
                        project_access(store, p, project)?;
                    }
                }
            } else if t["kind"] == "review" {
                if let Some(project) = t["project"].as_str() {
                    project_access(store, p, project)?;
                    let ok: bool = store.db()?.query_row(
                        "SELECT EXISTS(SELECT 1 FROM project_plans WHERE id=? AND project=?)",
                        params![id, project],
                        |r| r.get(0),
                    )?;
                    ensure!(ok, "Project suggestion already handled or unavailable");
                } else {
                    let (file,share):(String,Option<String>)=store.db()?.query_row("SELECT a.path,coalesce(s.share,json_extract(j.request,'$.share')) FROM proposals a LEFT JOIN share_proposals s ON s.id=a.id LEFT JOIN jobs j ON j.id=a.job WHERE a.id=? AND a.status='pending'",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("Suggestion already handled or unavailable")?;
                    file_access(store, p, Path::new(&file))?;
                    if let Some(grant) = p["share"].as_str() {
                        ensure!(share.as_deref() == Some(grant), "Unavailable proposal");
                    }
                }
            } else {
                bail!("Request unavailable");
            }
        }
        _ => bail!("Unsupported link target"),
    }
    Ok(())
}

pub fn make(store: &Store, p: &Value) -> Result<Value> {
    let kind = required(p, "kind")?;
    let t = if kind == "file" {
        file_target(store, p)?
    } else {
        let id = p["id"]
            .as_str()
            .or_else(|| p["project"].as_str())
            .context("Choose a link target")?;
        let mut t = json!({"kind":kind,"id":id});
        if kind == "project" && !p["view"].is_null() {
            t["view"] = json!(required(p, "view")?);
            if p["origin"].is_null() && !p["registerOptions"].is_null() {
                t["registerOptions"] = p["registerOptions"].clone();
            }
        }
        if kind == "review" {
            t["project"] = p["project"].clone();
        }
        validate(store, p, &t)?;
        t
    };
    bookmark(store, p, t)
}

// Internal callers have already authorized the source and computed the coordinates.
// Resolution always checks access and revision again.
pub(crate) fn bookmark(store: &Store, p: &Value, mut t: Value) -> Result<Value> {
    clean(&mut t);
    let kind = required(&t, "kind")?;
    let own = owner(p).to_string();
    let mut url = reqwest::Url::parse(&format!("rowbin://{kind}/{}", uid()))?;
    if let Some(view) = t["view"].as_str() {
        url.path_segments_mut().unwrap().push("view").push(view);
    }
    for name in ["page", "range"] {
        if !t[name].is_null() {
            let value = t[name]
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| t[name].to_string());
            url.query_pairs_mut().append_pair(name, &value);
        }
    }
    let url = url.as_str().replace("%3A", ":");
    ensure!(url.len() <= 2048, "Choose a shorter link target");
    let target = t.to_string();
    let db = store.db()?;
    let existing: Option<String> = db
        .query_row(
            "SELECT url FROM bookmarks WHERE target=? AND owner=?",
            params![target, own],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(link) = existing {
        return Ok(json!({"appLink":link}));
    }
    db.execute(
        "INSERT INTO bookmarks(url,target,owner) VALUES(?,?,?)",
        params![url.as_str(), target, own],
    )?;
    Ok(json!({"appLink":url}))
}

pub fn resolve(store: &Store, url: &str) -> Result<Value> {
    ensure!(
        url.len() <= 2048 && url.starts_with("rowbin://") && !url.chars().any(char::is_control),
        "Invalid Rowbin link"
    );
    let (data, scope): (String, String) = store
        .db()?
        .query_row(
            "SELECT target,owner FROM bookmarks WHERE url=?",
            [url],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context(
            "This link is unavailable in the current profile. Check the link or request a new one.",
        )?;
    let mut target: Value = serde_json::from_str(&data)?;
    validate(store, &serde_json::from_str(&scope)?, &target)?;
    if let Some(doc) = target["fileId"].as_str() {
        target["path"] = json!(path(store, doc)?);
    }
    if target["kind"] == "review" {
        let id = required(&target, "id")?;
        let job: bool =
            store
                .db()?
                .query_row("SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?)", [id], |r| {
                    r.get(0)
                })?;
        if job {
            target["kind"] = json!("activity");
        }
    }
    Ok(target)
}
