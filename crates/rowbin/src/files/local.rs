//! Local filesystem adapter. Listing and organization never need a decoder
//! for unrecognized files, and copying a draft never consumes that draft.
use super::{Operation, Scope, recovery};
use crate::{
    formats, links,
    store::{
        FileStamp, Snapshot, Store, backup, canonical, has_working_copy, hash, open_regular,
        persist, recent, request_path, required,
    },
    versions, workspace,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{ffi::OsStr, fs, io::Write, path::Path};
use tempfile::NamedTempFile;

pub(crate) fn private(store: &Store, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(store.home()) else {
        return false;
    };
    let Some(first) = relative.iter().next().and_then(OsStr::to_str) else {
        return false;
    };
    let first = first.to_ascii_lowercase();
    matches!(
        first.as_str(),
        "tessdata" | "models.dev.json" | "service.lock" | "workspace.lock"
    ) || first == "workspace.sqlite3"
        || first.starts_with("workspace.sqlite3-")
        || (first.starts_with("workspace-v") && first.ends_with(".sock"))
}
pub(crate) fn visible(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|s| !s.starts_with('.') && !s.starts_with("~$"))
}
fn list(store: &Store, scope: &Scope, path: &Path, only_supported: bool) -> Result<Value> {
    let mut files = vec![];
    for entry in fs::read_dir(path)?.flatten() {
        let name = entry.file_name();
        let path = entry.path();
        if !visible(&name) || private(store, &path) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let kind = formats::kind(&path).ok();
        if ft.is_dir() || ft.is_file() && (kind.is_some() || (!only_supported && scope.other_files))
        {
            files.push(
                json!({"name":name.to_str(),"path":path,"folder":ft.is_dir(),
                "kind":if ft.is_dir(){"folder"}else{kind.unwrap_or("other")},
                "supported":ft.is_file()&&kind.is_some()}),
            );
        }
    }
    files.sort_by_cached_key(|e| {
        (
            e["folder"] != true,
            e["name"].as_str().unwrap().to_lowercase(),
        )
    });
    scope.check(&*store.db()?)?;
    Ok(json!(files))
}

fn create(store: &Store, scope: &Scope, path: &Path, p: &Value) -> Result<Value> {
    let ext = formats::kind(path)?;
    let mut db = store.db()?;
    scope.check(&db)?;
    ensure!(
        scope.root.is_none() || p["expected"].is_null(),
        "Create cannot replace an existing file"
    );
    let expected = p["expected"].as_str().unwrap_or("");
    ensure!(
        !has_working_copy(&db, path)?,
        "Unsaved changes or a local version exist at that path"
    );
    let bytes = if let Some(data) = p["data"].as_str() {
        STANDARD.decode(data)?
    } else if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("tsv"))
    {
        b"Column 1\tColumn 2\tColumn 3\n\t\t\n".to_vec()
    } else {
        formats::blank(ext)?
    };
    formats::validate(ext, &bytes)?;
    backup(&mut db, path, expected)?;
    let tx = db.transaction()?;
    versions::record(&tx, path, &bytes, "manual", "Created document")?;
    versions::prune(&tx, path)?;
    recent(&tx, path)?;
    let id = workspace::record(&tx, path, &hash(&bytes), "create")?;
    persist(path, expected, &bytes)?;
    tx.commit()?;
    let mut opened = Snapshot::load(&db, path)?.opened()?;
    opened["fileId"] = json!(id);
    Ok(opened)
}

struct State {
    meta: Value,
    stamp: Option<FileStamp>,
    // Materialize editable files only. Other formats are streamed from disk.
    bytes: Option<Vec<u8>>,
}
impl State {
    fn read(store: &Store, path: &Path, fallback: bool) -> Result<Self> {
        let stamp = if path.try_exists()? {
            Some(FileStamp::read(&open_regular(path)?)?)
        } else {
            None
        };
        if let Ok(kind) = formats::kind(path) {
            match store.snapshot(path) {
                Ok(s) => {
                    let mut meta = s.metadata();
                    meta["supported"] = json!(true);
                    let bytes = (s.pdf.is_none() && s.dataset.is_none()).then_some(s.bytes);
                    return Ok(Self { meta, stamp, bytes });
                }
                Err(error)
                    if !fallback || stamp.is_none() || has_working_copy(&*store.db()?, path)? =>
                {
                    return Err(error);
                }
                // An unreadable format can still be moved or copied without
                // trying to interpret its bytes. Never mask a missing draft.
                Err(_) => return Self::metadata(path, stamp, kind),
            }
        }
        Self::metadata(path, stamp, "other")
    }
    fn metadata(path: &Path, stamp: Option<FileStamp>, kind: &str) -> Result<Self> {
        let stamp = stamp.context("File does not exist")?;
        let rev = stamp.revision();
        Ok(Self {
            stamp: Some(stamp),
            bytes: None,
            meta: json!({"path":path,"name":path.file_name().and_then(OsStr::to_str),
            "kind":kind,"revision":rev,"base":rev,"dirty":false,"localVersion":null,
            "conflict":false,"readOnly":true,"supported":false,"size":stamp.length}),
        })
    }
    fn for_change(
        store: &Store,
        scope: &Scope,
        path: &Path,
        op: Operation,
        rev: &str,
    ) -> Result<Self> {
        let state = Self::read(store, path, scope.other_files)?;
        ensure!(
            state.meta["revision"] == rev,
            "Conflict: file changed. Check status again."
        );
        ensure!(
            state.meta["conflict"] != true,
            "Resolve the file conflict in Rowbin first"
        );
        ensure!(state.stamp.is_some(), "File no longer exists");
        if op == Operation::Trash {
            ensure!(
                state.meta["dirty"] != true && state.meta["localVersion"].is_null(),
                "Publish or discard the working copy before moving to Trash"
            );
        }
        Ok(state)
    }
    fn verify(&self, db: &Connection, path: &Path) -> Result<()> {
        let stamp = if path.try_exists()? {
            Some(FileStamp::read(&open_regular(path)?)?)
        } else {
            None
        };
        ensure!(self.stamp == stamp, "Conflict: file changed on disk");
        let working = self.meta["dirty"] == true || self.meta["localVersion"].is_string();
        ensure!(
            working == has_working_copy(db, path)?,
            "Conflict: working copy changed"
        );
        if working {
            let s = Snapshot::load(db, path)?;
            ensure!(
                self.meta["revision"] == s.rev
                    && self.meta["localVersion"] == json!(s.local)
                    && self.meta["conflict"] == s.conflict,
                "Conflict: working copy changed"
            );
        }
        Ok(())
    }
}
fn status(store: &Store, scope: &Scope, path: &Path, fallback: bool) -> Result<Value> {
    let mut state = State::read(store, path, scope.other_files && fallback)?;
    let db = store.db()?;
    scope.check(&db)?;
    state.verify(&db, path)?;
    state.meta["fileId"] = json!(links::document_id(&db, path)?);
    Ok(state.meta)
}
pub(super) fn unused(db: &Connection, dest: &Path) -> Result<()> {
    ensure!(
        !dest.try_exists()? && !dest.is_symlink(),
        "Destination already exists"
    );
    let name = dest.to_string_lossy();
    ensure!(!db.query_row("SELECT EXISTS(SELECT 1 FROM versions WHERE path=?1 UNION ALL
        SELECT 1 FROM documents WHERE path=?1 UNION ALL SELECT 1 FROM proposals WHERE path=?1 AND status='pending')",
        [&name],|r|r.get::<_,bool>(0))? && !has_working_copy(db,dest)?,
        "Destination already has history or a working copy");
    Ok(())
}
fn duplicate(
    store: &Store,
    scope: &Scope,
    path: &Path,
    dest: &Path,
    state: &State,
    p: &Value,
) -> Result<Value> {
    let parent = dest.parent().context("Choose a destination folder")?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    if let Some(bytes) = &state.bytes {
        tmp.write_all(bytes)?;
    } else {
        let mut input = open_regular(path)?;
        ensure!(
            Some(FileStamp::read(&input)?) == state.stamp,
            "Conflict: file changed"
        );
        let count = std::io::copy(&mut input, &mut tmp)?;
        ensure!(
            count == state.meta["size"],
            "Conflict: file changed while copying"
        );
    }
    tmp.as_file().sync_all()?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    scope.check(&tx)?;
    scope.path(store, path, false)?;
    scope.path(store, dest, false)?;
    ensure!(canonical(dest)? == dest, "Destination folder changed");
    unused(&tx, dest)?;
    crate::projects::files::prepare_copy(&tx, p, dest)?;
    state.verify(&tx, path)?;
    let mut result = state.meta.clone();
    if let Some(bytes) = &state.bytes {
        versions::record(&tx, dest, bytes, "manual", "Duplicated file")?;
        versions::prune(&tx, dest)?;
        recent(&tx, dest)?;
    }
    result["path"] = json!(dest);
    result["name"] = json!(dest.file_name().and_then(OsStr::to_str));
    result["dirty"] = json!(false);
    result["localVersion"] = Value::Null;
    result["base"] = result["revision"].clone();
    let published = tmp.persist_noclobber(dest)?;
    if result["supported"] == false {
        result = State::metadata(
            dest,
            Some(FileStamp::read(&published)?),
            required(&result, "kind")?,
        )?
        .meta;
    }
    result["fileId"] = json!(workspace::record(
        &tx,
        dest,
        required(&result, "revision")?,
        "duplicate"
    )?);
    tx.commit()?;
    Ok(result)
}

// Inspect latent conflicts before asking a human to approve a write. The
// checks are repeated before publication because the job can wait indefinitely.
pub(super) fn preflight(
    store: &Store,
    scope: &Scope,
    op: Operation,
    p: &Value,
) -> Result<Option<(String, FileStamp)>> {
    use Operation::*;
    let path = Path::new(required(p, "path")?);
    match op {
        List | Status => Ok(None),
        ProposeChangeSet | GetChangeSet => anyhow::bail!("Use the change set handler"),
        Create | Mkdir => {
            let db = store.db()?;
            scope.check(&db)?;
            ensure!(
                !path.try_exists()? && !has_working_copy(&db, path)?,
                "Destination already exists or has a working copy"
            );
            Ok(None)
        }
        Move | Duplicate | Trash => {
            let state = State::for_change(store, scope, path, op, required(p, "revision")?)?;
            let db = store.db()?;
            scope.check(&db)?;
            state.verify(&db, path)?;
            if op != Trash {
                unused(&db, Path::new(required(p, "to")?))?;
            }
            Ok(Some((
                links::document_id(&db, path)?,
                state.stamp.context("File no longer exists")?,
            )))
        }
    }
}

pub(super) fn execute(
    store: &Store,
    scope: &Scope,
    op: Operation,
    p: &Value,
    step: Option<&super::changesets::Step>,
) -> Result<Value> {
    use Operation::*;
    ensure!(
        !Path::new(required(p, "path")?).is_symlink(),
        "Cannot follow symlinks"
    );
    let path = request_path(p)?;
    scope.path(store, &path, matches!(op, List | Mkdir))?;
    match op {
        List => return list(store, scope, &path, p["supportedOnly"] == true),
        Status => {
            return status(
                store,
                scope,
                &path,
                p["metadataFallback"] == true || scope.request["share"].is_string(),
            );
        }
        Mkdir => {
            let db = store.db()?;
            scope.check(&db)?;
            if let Some(step) = step {
                step.check(&db, &path, None)?;
            }
            fs::create_dir(&path)?;
            if let Some(step) = step {
                step.created(&db, &path)?;
            }
            return Ok(json!({"path":path,"folder":true}));
        }
        Create => return create(store, scope, &path, p),
        _ => (),
    }
    let rev = required(p, "revision")?;
    let state = State::for_change(store, scope, &path, op, rev)?;
    let stamp = state.stamp.context("File no longer exists")?;
    if op == Trash {
        return trash(store, scope, &path, &state, rev);
    }
    let raw = Path::new(required(p, "to")?);
    ensure!(!raw.is_symlink(), "Cannot follow symlinks");
    let dest = canonical(raw)?;
    scope.path(store, &dest, false)?;
    {
        let mut db = store.db()?;
        scope.check(&db)?;
        unused(&db, &dest)?;
        if op == Move {
            state.verify(&db, &path)?;
            let file_id = links::document_id(&db, &path)?;
            if let Some(step) = step {
                step.check(&db, &dest, Some(&state.meta))?;
            }
            let revision = recovery::publish(
                &mut db,
                &path,
                &dest,
                rev,
                stamp,
                state.meta["supported"] == false,
                step,
            )?;
            return Ok(json!({"from":path,"path":dest,"revision":revision,"fileId":file_id}));
        }
    }
    duplicate(store, scope, &path, &dest, &state, p)
}
fn trash(store: &Store, scope: &Scope, path: &Path, state: &State, rev: &str) -> Result<Value> {
    let mut db = store.db()?;
    let tx = db.transaction()?;
    scope.check(&tx)?;
    state.verify(&tx, path)?;
    let src = path.to_string_lossy();
    if let Some(bytes) = &state.bytes {
        versions::record(
            &tx,
            path,
            bytes,
            if scope.root.is_some() {
                "mcp"
            } else {
                "manual"
            },
            "Before moving to Trash",
        )?;
        versions::prune(&tx, path)?;
    }
    let id = workspace::record(&tx, path, rev, "trash")?;
    tx.execute("DELETE FROM documents WHERE path=?", [&src])?;
    tx.execute("DELETE FROM recent WHERE path=?", [&src])?;
    tx.execute(
        "UPDATE proposals SET status='rejected' WHERE path=? AND status='pending'",
        [&src],
    )?;
    state.verify(&tx, path)?;
    #[cfg(not(target_os = "macos"))]
    trash::delete(path)?;
    #[cfg(target_os = "macos")]
    {
        let result = std::process::Command::new("/usr/bin/trash")
            .arg(path)
            .output()
            .context("macOS Trash is unavailable")?;
        ensure!(result.status.success(), "Could not move file to Trash");
    }
    ensure!(!path.try_exists()?, "Could not move file to Trash");
    tx.commit()?;
    Ok(json!({"trashed":path,"fileId":id}))
}
