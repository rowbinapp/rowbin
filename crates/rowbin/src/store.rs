use crate::analytics::{self, Dataset};
use crate::{
    formats::{self, Change},
    versions,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use tokio_util::sync::CancellationToken;

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing {key}"))
}
pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn canonical(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "Choose an absolute path");
    if path.try_exists()? {
        return Ok(path.canonicalize()?);
    }
    let parent = path
        .parent()
        .context("Missing parent directory")?
        .canonicalize()?;
    let file = path.file_name().context("Missing file name")?;
    Ok(parent.join(file))
}
pub fn scoped(root: &Path, file: &str) -> Result<PathBuf> {
    let file = canonical(&root.join(file))?;
    ensure!(
        file.starts_with(root) && file != root,
        "File must be inside the authorized workspace"
    );
    Ok(file)
}
/// Scope is established by the MCP server and rechecked by the broker.
pub fn request_path(p: &Value) -> Result<PathBuf> {
    let file = required(p, "path")?;
    let path = canonical(Path::new(file))?;
    if let Some(root) = p["root"].as_str() {
        ensure!(
            path.starts_with(Path::new(root)),
            "Outside the authorized workspace"
        );
    }
    Ok(path)
}
/// Identify the open file and detect replacement or changes between reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    device: u64,
    inode: u64,
    pub(crate) length: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl FileStamp {
    #[cfg(windows)]
    pub(crate) fn read(file: &fs::File) -> Result<Self> {
        let info = crate::windows::identity(file)?;
        Ok(Self {
            device: info.volume,
            inode: info.index,
            length: file.metadata()?.len(),
            modified: (info.write, 0),
            changed: (info.change, 0),
        })
    }
    #[cfg(unix)]
    pub(crate) fn read(file: &fs::File) -> Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata()?;
        Ok(Self {
            device: m.dev(),
            inode: m.ino(),
            length: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }
}

#[cfg(windows)]
pub(crate) fn open_regular(path: &Path) -> Result<fs::File> {
    crate::windows::open(path, false)
}
#[cfg(unix)]
pub(crate) fn open_regular(path: &Path) -> Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    ensure!(path.symlink_metadata()?.is_file(), "Choose a regular file");
    #[cfg(target_os = "macos")]
    let follow_policy = libc::O_NOFOLLOW_ANY;
    #[cfg(not(target_os = "macos"))]
    let follow_policy = libc::O_NOFOLLOW;
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(follow_policy)
        .open(path)?;
    Ok(f)
}
fn read(path: &Path) -> Result<Vec<u8>> {
    let f = open_regular(path)?;
    ensure!(
        f.metadata()?.len() <= formats::MAX_FILE as u64,
        "Files larger than 64 MiB are unsupported"
    );
    let mut data = Vec::new();
    f.take(formats::MAX_FILE as u64 + 1)
        .read_to_end(&mut data)?;
    ensure!(
        data.len() <= formats::MAX_FILE,
        "File changed size, reopen it"
    );
    Ok(data)
}
fn on_disk(path: &Path) -> Result<Option<Vec<u8>>> {
    if !path.try_exists()? {
        ensure!(
            !path.is_symlink(),
            "Cannot write through a dangling symlink"
        );
        return Ok(None);
    }
    Ok(Some(read(path).with_context(|| {
        format!("Could not read {}", path.display())
    })?))
}
pub fn disk_revision(path: &Path) -> Result<String> {
    Ok(on_disk(path)?.as_deref().map(hash).unwrap_or_default())
}
pub(crate) fn persist(path: &Path, expected: &str, bytes: &[u8]) -> Result<()> {
    ensure!(bytes.len() <= formats::MAX_FILE, "Output exceeds 64 MiB");
    let parent = path.parent().context("Missing destination directory")?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    if !expected.is_empty() {
        let meta = path.symlink_metadata()?;
        ensure!(
            meta.is_file() && !meta.permissions().readonly(),
            "File is read only. Save a copy instead."
        );
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    tmp.as_file().sync_all()?;
    ensure!(
        disk_revision(path)? == expected,
        "Conflict: file changed on disk. Reload or save a copy."
    );
    if expected.is_empty() {
        tmp.persist_noclobber(path)?;
    } else {
        tmp.persist(path)?;
    }
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

pub struct Snapshot {
    pub(crate) dataset: Option<Dataset>,
    pub pdf: Option<crate::pdf::Document>,
    pub path: PathBuf,
    pub kind: &'static str,
    pub bytes: Vec<u8>,
    pub rev: String,
    pub base: String,
    pub dirty: bool,
    pub conflict: bool,
    pub local: Option<String>,
}
impl Snapshot {
    fn load(db: &Connection, path: &Path) -> Result<Self> {
        let kind = formats::kind(path)?;
        ensure!(kind != "pdf", "PDF files are read-only");
        let draft: Option<(String, Vec<u8>)> = db
            .query_row(
                "SELECT base,content FROM drafts WHERE path=?",
                [path.to_string_lossy()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        // An unreadable or removed original cannot prevent recovery of a
        // previously validated draft. It does prevent in-place saving.
        let dirty = draft.is_some();
        let local = versions::head(db, path)?;
        let disk = match on_disk(path) {
            Ok(file) => file,
            Err(_) if dirty || local.is_some() => None,
            Err(e) => return Err(e),
        };
        let disk_rev = disk.as_deref().map(hash).unwrap_or_default();
        let (base, bytes) = match draft {
            Some(d) => d,
            None if local.is_some() => {
                let h = local.as_ref().unwrap();
                (h.base.clone(), versions::bytes(db, path, &h.id)?)
            }
            None => (
                disk_rev.clone(),
                disk.with_context(|| format!("File does not exist: {}", path.display()))?,
            ),
        };
        formats::preflight(kind, &bytes)?;
        let rev = if dirty || local.is_some() {
            hash(&bytes)
        } else {
            disk_rev.clone()
        };
        Ok(Self {
            dataset: None,
            path: path.to_path_buf(),
            pdf: None,
            kind,
            bytes,
            rev,
            local: local.map(|head| head.id),
            conflict: base != disk_rev,
            base,
            dirty,
        })
    }
    pub fn metadata(&self) -> Value {
        let mut meta = json!({"path":self.path,"kind":self.kind,"name":self.path.file_name().map(|s|s.to_string_lossy()),"revision":self.rev,"base":self.base,"dirty":self.dirty,"localVersion":self.local,"conflict":self.conflict,"size":self.pdf.as_ref().map(|d|d.size()).unwrap_or(self.bytes.len() as u64)});
        if let Some(dataset) = &self.dataset {
            meta["size"] = json!(dataset.size());
            meta["engine"] = json!("duckdb");
            meta["readOnly"] = json!(true);
        }
        meta
    }
    pub fn inspect(&self, p: &Value) -> Result<Value> {
        self.inspect_with(p, &tokio_util::sync::CancellationToken::new())
    }
    pub fn project(&self, p: &Value, stop: &tokio_util::sync::CancellationToken) -> Result<Value> {
        if self.dataset.is_some() {
            return analytics::inspect(self, p, stop);
        }
        if let Some(pdf) = &self.pdf {
            pdf.inspect(p, stop)
        } else {
            formats::inspect(self.kind, &self.bytes, p)
        }
    }
    pub fn inspect_with(
        &self,
        p: &Value,
        stop: &tokio_util::sync::CancellationToken,
    ) -> Result<Value> {
        if let Some(revision) = p["revision"].as_str() {
            self.check(revision)?;
        }
        ensure!(
            self.dataset.is_some()
                || (p["stats"].is_null()
                    && p["sort"].is_null()
                    && p["columnOffset"].as_u64().unwrap_or(0) == 0
                    && p["descending"] != true),
            "Column statistics, sorting and column paging require a Parquet or large CSV/TSV dataset"
        );
        let mut obj = self.metadata();
        let data = self.project(p, stop)?;
        obj.as_object_mut()
            .unwrap()
            .extend(data.as_object().unwrap().clone());
        Ok(obj)
    }
    fn opened(&self) -> Result<Value> {
        if self.dataset.is_some() {
            let mut obj = self.metadata();
            obj["data"] = json!("");
            return Ok(obj);
        }
        if let Some(pdf) = &self.pdf {
            let mut obj = self.metadata();
            obj["pdf"] = pdf.describe();
            obj["data"] = json!("");
            return Ok(obj);
        }
        formats::validate(self.kind, &self.bytes)?;
        let mut obj = self.metadata();
        obj["data"] = Value::String(STANDARD.encode(&self.bytes));
        Ok(obj)
    }
    fn check(&self, revision: &str) -> Result<()> {
        ensure!(
            self.rev == revision,
            "Conflict: the working copy changed. Reopen it to see the latest version."
        );
        Ok(())
    }
    fn set_draft(&self, db: &Connection, bytes: &[u8]) -> Result<Value> {
        Self::write_draft(db, &self.path, &self.base, self.conflict, bytes)
    }
    fn write_draft(
        db: &Connection,
        path: &Path,
        base: &str,
        conflict: bool,
        bytes: &[u8],
    ) -> Result<Value> {
        ensure!(bytes.len() <= formats::MAX_FILE, "Draft exceeds 64 MiB");
        let rev = hash(bytes);
        let local = versions::head(db, path)?;
        let dirty = local
            .as_ref()
            .map(|h| h.digest != rev)
            .unwrap_or(rev != base || conflict);
        let path = path.to_string_lossy();
        if dirty {
            db.execute(
                "INSERT OR REPLACE INTO drafts(path,base,content,updated) VALUES (?,?,?,?)",
                params![path, base, bytes, now()],
            )?;
        } else {
            db.execute("DELETE FROM drafts WHERE path=?", [path])?;
        }
        Ok(json!({"revision":rev,"dirty":dirty,"base":base,"conflict":conflict}))
    }
    fn keep(
        &self,
        db: &Connection,
        bytes: &[u8],
        origin: &str,
        description: &str,
    ) -> Result<String> {
        formats::validate(self.kind, bytes)?;
        if self.local.is_none()
            && !self.conflict
            && self.dirty
            && let Some(before) = on_disk(&self.path)?
        {
            versions::record(db, &self.path, &before, "original", "Original on disk")?;
        }
        if self.dirty || self.local.is_none() {
            versions::record(
                db,
                &self.path,
                &self.bytes,
                if self.dirty { "manual" } else { "original" },
                if self.dirty {
                    "Before changes"
                } else {
                    "Original on disk"
                },
            )?;
        }
        let id = versions::record(db, &self.path, bytes, origin, description)?;
        versions::activate(db, &self.path, &id, &self.base)?;
        recent(db, &self.path)?;
        Ok(id)
    }
    fn save(&self, db: &mut Connection, dest: &Path, expected: &str, replace: bool) -> Result<()> {
        ensure!(
            formats::kind(dest)? == self.kind,
            "Save As must keep the same file format"
        );
        formats::validate(self.kind, &self.bytes)?;
        if self.path == dest {
            if self.local.is_some() && !replace {
                let tx = db.transaction()?;
                let id = versions::record(&tx, dest, &self.bytes, "manual", "Saved locally")?;
                versions::activate(&tx, dest, &id, &self.base)?;
                recent(&tx, dest)?;
                tx.commit()?;
                return Ok(());
            }
            ensure!(
                !self.conflict,
                "Conflict: file changed on disk. Reload or save a copy."
            );
            if let Some(before) = on_disk(dest)? {
                formats::guard(self.kind, &before, &self.bytes)?;
            }
        } else {
            ensure!(
                !has_working_copy(db, dest)?,
                "Destination has unsaved changes or an active local version"
            );
        }
        backup(db, dest, expected)?;
        let tx = db.transaction()?;
        versions::record(
            &tx,
            dest,
            &self.bytes,
            "manual",
            if dest == self.path {
                "Saved to disk"
            } else {
                "Saved a copy"
            },
        )?;
        if dest == self.path {
            versions::release(&tx, dest)?;
        }
        tx.execute(
            "DELETE FROM drafts WHERE path=?",
            [self.path.to_string_lossy()],
        )?;
        recent(&tx, dest)?;
        versions::prune(&tx, dest)?;
        persist(dest, expected, &self.bytes)?;
        tx.commit()?;
        Ok(())
    }
}

pub(crate) fn has_working_copy(db: &Connection, path: &Path) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM drafts WHERE path=?1 UNION ALL SELECT 1 FROM local_heads WHERE path=?1)",
        [path.to_string_lossy()],|row|row.get(0))?)
}

/// Commit a recoverable original before any filesystem replacement. Filesystem
/// renames and SQLite transactions cannot be committed as one atomic operation.
fn backup(db: &mut Connection, dest: &Path, expected: &str) -> Result<()> {
    if expected.is_empty() {
        return Ok(());
    }
    let before = on_disk(dest)?.context("Conflict: original file moved or deleted")?;
    ensure!(
        hash(&before) == expected,
        "Conflict: file changed on disk. Reload or save a copy."
    );
    let tx = db.transaction()?;
    // Retain the actual pre-write version even if its last occurrence is
    // older than the per-file window. The content itself is deduplicated.
    versions::record(&tx, dest, &before, "original", "Original on disk")?;
    versions::prune(&tx, dest)?;
    tx.commit()?;
    Ok(())
}

#[derive(Clone)]
pub struct Store {
    db: Arc<Mutex<Connection>>,
    home: Arc<PathBuf>,
}
fn recent(db: &Connection, path: &Path) -> Result<()> {
    let path = path.to_string_lossy();
    db.execute(
        "INSERT OR REPLACE INTO recent(path,updated) VALUES(?,?)",
        params![path, now()],
    )?;
    Ok(())
}
pub fn json_rows<P: rusqlite::Params>(db: &Connection, sql: &str, params: P) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    stmt.query_map(params, |row| row.get::<_, String>(0))?
        .map(|v| Ok(serde_json::from_str(&v?)?))
        .collect()
}
impl Store {
    pub fn start(home: &Path) -> Result<Self> {
        let db = Connection::open(home.join("workspace.sqlite3"))?;
        let schema: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!(
            schema <= versions::SCHEMA,
            "This workspace needs a newer version of Rowbin."
        );
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS drafts(path TEXT PRIMARY KEY,base TEXT NOT NULL,content BLOB NOT NULL,updated INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS recent(path TEXT PRIMARY KEY,updated INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,path TEXT NOT NULL,rev TEXT NOT NULL,edits TEXT NOT NULL,preview TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,job TEXT);
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,thread TEXT NOT NULL,request TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,result TEXT);
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS events_by_job ON events(job,id);
        CREATE INDEX IF NOT EXISTS jobs_by_thread ON jobs(thread,created);
        CREATE TABLE IF NOT EXISTS pdf_pages(revision TEXT NOT NULL,engine TEXT NOT NULL,page INTEGER NOT NULL,body BLOB NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(revision,engine,page));
        CREATE TABLE IF NOT EXISTS checkpoints(job TEXT NOT NULL,row_no INTEGER NOT NULL,output TEXT NOT NULL, PRIMARY KEY(job,row_no));
        UPDATE jobs SET status='interrupted' WHERE status IN ('running','waiting');
        ")?;
        // Only a brand new profile gets the Home setup. A missing preference on an
        // existing profile keeps the full workspace, even if its recent list is empty.
        if schema == 0 {
            db.execute(
                "INSERT OR IGNORE INTO settings(name,value) VALUES('workspaceFeatures',?)",
                [json!({"onboarded":false}).to_string()],
            )?;
        }
        versions::migrate(&db)?;
        crate::templates::migrate(&db)?;
        crate::links::migrate(&db)?;
        crate::charts::migrate(&db)?;
        crate::builtin::migrate(&db)?;
        crate::projects::migrate(&db)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS shares(id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS share_proposals(id TEXT PRIMARY KEY,share TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS file_moves(seq INTEGER PRIMARY KEY,src TEXT NOT NULL,dest TEXT NOT NULL,revision TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS share_log(seq INTEGER PRIMARY KEY,share TEXT NOT NULL,client TEXT NOT NULL,tool TEXT NOT NULL,path TEXT,result TEXT NOT NULL,created INTEGER NOT NULL);")?;
        // Synchronous MCP reads have no job. Relate other audit events to
        // their job so the Activity feed doesn't display the same work twice.
        let has_job: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('share_log') WHERE name='job')",
            [],
            |r| r.get(0),
        )?;
        if !has_job {
            db.execute_batch("ALTER TABLE share_log ADD COLUMN job TEXT")?;
        }
        db.execute_batch("COMMIT;")?;
        Ok(Self {
            db: Arc::new(Mutex::new(db)),
            home: Arc::new(home.to_path_buf()),
        })
    }
    pub fn home(&self) -> &Path {
        &self.home
    }
    pub fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| anyhow::anyhow!("Restart the workspace service"))
    }
    pub fn setting(&self, name: &str) -> Result<Value> {
        let value: Option<String> = self
            .db()?
            .query_row("SELECT value FROM settings WHERE name=?", [name], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(if let Some(raw) = value {
            serde_json::from_str(&raw)?
        } else {
            Value::Null
        })
    }
    pub fn set(&self, name: &str, value: &Value) -> Result<()> {
        self.db()?.execute(
            "INSERT OR REPLACE INTO settings(name,value) VALUES(?,?)",
            params![name, value.to_string()],
        )?;
        Ok(())
    }
    /// Read the exact canonical path checked by request_path. Resolving it
    /// again could follow a symlink installed after the MCP root check.
    pub(crate) fn snapshot(&self, path: &Path) -> Result<Snapshot> {
        self.snapshot_with(path, &CancellationToken::new())
    }
    pub(crate) fn dataset(
        &self,
        path: &Path,
        kind: &str,
        stop: &CancellationToken,
    ) -> Result<Option<Dataset>> {
        if !matches!(kind, "csv" | "parquet") || has_working_copy(&*self.db()?, path)? {
            return Ok(None);
        }
        Dataset::detect(path, kind, stop, false)
    }
    pub(crate) fn snapshot_with(&self, path: &Path, stop: &CancellationToken) -> Result<Snapshot> {
        self.read_source(path, stop, false)
    }
    // DuckDB can scan small files in place too. Only an actual draft or local
    // version should be serialized when joining one to a larger dataset.
    pub(crate) fn read_source(
        &self,
        path: &Path,
        stop: &CancellationToken,
        analytical: bool,
    ) -> Result<Snapshot> {
        let kind = formats::kind(path)?;
        let data = if analytical && kind == "csv" && !has_working_copy(&*self.db()?, path)? {
            Dataset::detect(path, kind, stop, true)?
        } else {
            self.dataset(path, kind, stop)?
        };
        if let Some(dataset) = data {
            let rev = dataset.revision().to_owned();
            return Ok(Snapshot {
                dataset: Some(dataset),
                pdf: None,
                path: path.into(),
                kind,
                bytes: vec![],
                rev: rev.clone(),
                base: rev,
                dirty: false,
                conflict: false,
                local: None,
            });
        }
        if kind == "pdf" {
            let pdf = crate::pdf::Document::open(self, path)?;
            let rev = pdf.revision().to_string();
            return Ok(Snapshot {
                dataset: None,
                pdf: Some(pdf),
                path: path.into(),
                kind: "pdf",
                bytes: vec![],
                rev: rev.clone(),
                base: rev,
                dirty: false,
                conflict: false,
                local: None,
            });
        }
        let db = self.db()?;
        Snapshot::load(&db, path)
    }
    pub(crate) fn source(&self, input: &Value) -> Result<Snapshot> {
        self.snapshot(&request_path(input)?)
    }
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
        self.propose_run(path, revision, edits, job, None)
    }
    pub fn propose_run(
        &self,
        path: &Path,
        revision: &str,
        edits: &Value,
        job: Option<&str>,
        output: Option<crate::builtin::Output<'_>>,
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
        self.review(id, approve, save, None)
    }
    fn review(&self, id: &str, approve: bool, save: bool, to: Option<&str>) -> Result<Value> {
        let mut db = self.db()?;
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
            persist(path, &s.base, &bytes)?;
        } else if let Some(dest) = &target {
            persist(dest, "", &bytes)?;
        }
        tx.commit()?;
        Ok(
            json!({"id":id,"status":"applied","path":target.as_deref().unwrap_or(path),"saved":save||target.is_some(),"version":version}),
        )
    }
    pub fn files(&self, op: &str, p: &Value) -> Result<Value> {
        match op {
            "drafts" => {
                let db = self.db()?;
                let items = json_rows(&db,
                    "SELECT json_object('path',path,'base',base,'size',length(content),'updated',updated)
                     FROM drafts ORDER BY updated DESC", [])?;
                return Ok(json!(items));
            }
            "recent" => {
                let db = self.db()?;
                let mut q=db.prepare("SELECT r.path, d.path IS NOT NULL, h.id FROM recent r LEFT JOIN drafts d USING(path) LEFT JOIN local_heads h USING(path) ORDER BY d.updated DESC,r.updated DESC LIMIT 50")?;
                let rows = q
                    .query_map([], |r| {
                        Ok(json!({"path":r.get::<_,String>(0)?,"dirty":r.get::<_,bool>(1)?,"localVersion":r.get::<_,Option<String>>(2)?}))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                return Ok(json!(rows));
            }
            "inbox" => {
                let db = self.db()?;
                let mut stmt = db.prepare(
                    "SELECT id FROM proposals WHERE status='pending' ORDER BY created DESC LIMIT 100",
                )?;
                let pending = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let (waiting,running): (i64,i64) = db.query_row(
                    "SELECT count(*) FILTER(WHERE status='waiting'), count(*) FILTER(WHERE status='running') FROM jobs",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                let has_saved_charts: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM charts WHERE status='saved')",
                    [],
                    |row| row.get(0),
                )?;
                let latest: i64 =
                    db.query_row("SELECT coalesce(max(seq),0) FROM file_moves", [], |row| {
                        row.get(0)
                    })?;
                let moves = json_rows(
                    &db,
                    "SELECT json_object('from',src,'to',dest,'revision',revision) FROM file_moves WHERE seq>? ORDER BY seq",
                    [p["afterMove"].as_i64().unwrap_or(latest)],
                )?;
                return Ok(json!({
                    "pending": pending,
                    "charts": crate::charts::drafts(&db)?,
                    "hasSavedCharts": has_saved_charts,
                    "waiting": waiting,
                    "running": running,
                    "moveCursor": latest,
                    "moves": moves,
                }));
            }
            "proposals" => {
                return self.proposals(p["root"].as_str().map(Path::new), p["id"].as_str());
            }
            "apply" | "reject" => {
                return self.review(
                    required(p, "id")?,
                    op == "apply",
                    p["save"] == true,
                    p["to"].as_str(),
                );
            }
            "blank" => {
                let ext = required(p, "kind")?;
                return Ok(json!({"data":STANDARD.encode(formats::blank(ext)?)}));
            }
            _ => (),
        }
        let path = request_path(p)?;
        if op == "list" {
            return list(&path);
        }
        let ext = formats::kind(&path)?;
        if matches!(ext, "csv" | "parquet")
            && !matches!(op, "open" | "inspect" | "create")
            && let Some(dataset) = self.dataset(&path, ext, &CancellationToken::new())?
        {
            return match op {
                "stat" => Ok(self.snapshot(&path)?.metadata()),
                "reload" => self.snapshot(&path)?.opened(),
                "diskRevision" => Ok(json!(dataset.revision())),
                _ => bail!(analytics::READ_ONLY),
            };
        }
        if ext == "pdf" {
            match op {
                "stat" => return Ok(self.snapshot(&path)?.metadata()),
                "reload" => return self.snapshot(&path)?.opened(),
                "diskRevision" => return Ok(json!(self.snapshot(&path)?.rev)),
                "open" | "inspect" => (),
                _ => bail!("PDF files are read-only. Export a copy instead."),
            }
        }
        if op == "versions" {
            let db = self.db()?;
            let mut list = versions::list(&db, &path)?;
            if p["root"].is_string() {
                // Do not disclose aggregate usage outside the MCP root.
                list.as_object_mut().unwrap().remove("usedBytes");
            }
            return Ok(list);
        }
        if op == "versionDiff" {
            let pair = {
                let db = self.db()?;
                let current = if p["to"].as_str().is_none_or(|id| id == "current") {
                    let working = Snapshot::load(&db, &path)?;
                    if let Some(revision) = p["revision"].as_str() {
                        working.check(revision)?;
                    }
                    Some(working.bytes)
                } else {
                    None
                };
                versions::diff(&db, &path, p, current)?
            };
            return versions::compare(&path, pair, p);
        }
        if op == "versionPin" {
            let mut db = self.db()?;
            let tx = db.transaction()?;
            let pinned = versions::pin(&tx, &path, p)?;
            tx.commit()?;
            return Ok(pinned);
        }
        if op == "propose" {
            return self.propose(&path, required(p, "revision")?, &p["changes"], None);
        }
        if op == "inspect" {
            return self.snapshot(&path)?.inspect(p);
        }
        if op == "open" {
            let s = self.snapshot(&path)?;
            ensure!(
                s.dataset.is_none() || p["root"].is_null(),
                "Use inspect or query for read-only datasets"
            );
            let value = s.opened()?;
            let db = self.db()?;
            recent(&db, &path)?;
            return Ok(value);
        }
        let mut db = self.db()?;
        if op == "create" {
            let expected = p["expected"].as_str().unwrap_or("");
            ensure!(
                !has_working_copy(&db, &path)?,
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
            backup(&mut db, &path, expected)?;
            let tx = db.transaction()?;
            versions::record(&tx, &path, &bytes, "manual", "Created document")?;
            versions::prune(&tx, &path)?;
            recent(&tx, &path)?;
            persist(&path, expected, &bytes)?;
            tx.commit()?;
            return Snapshot::load(&db, &path)?.opened();
        }
        if op == "diskRevision" {
            return Ok(json!(disk_revision(&path)?));
        }
        if op == "draft" {
            let bytes = STANDARD.decode(p["data"].as_str().context("Missing file data")?)?;
            formats::validate(ext, &bytes)?;
            let revision = required(p, "revision")?;
            // The original can change before the first debounce. Keep the
            // editor's copy as a conflict without touching any other draft.
            if p["base"] == revision
                && versions::head(&db, &path)?.is_none()
                && revision.len() == 64
                && !db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM drafts WHERE path=?)",
                    [path.to_string_lossy()],
                    |r| r.get::<_, bool>(0),
                )?
            {
                let conflict = disk_revision(&path).as_deref().ok() != Some(revision);
                return Snapshot::write_draft(&db, &path, revision, conflict, &bytes);
            }
            let current = Snapshot::load(&db, &path)?;
            current.check(revision)?;
            return current.set_draft(&db, &bytes);
        }
        if op == "reload" {
            let tx = db.transaction()?;
            let current = Snapshot::load(&tx, &path)?;
            if current.local.is_some() {
                current.check(required(p, "revision")?)?;
                versions::release(&tx, &path)?;
            }
            if current.dirty && p["revision"] == current.rev {
                tx.execute("DELETE FROM drafts WHERE path=?", [path.to_string_lossy()])?;
            }
            // A missing or corrupted disk file rolls back the deletion.
            let file = Snapshot::load(&tx, &path)?.opened()?;
            tx.commit()?;
            return Ok(file);
        }
        let s = Snapshot::load(&db, &path)?;
        if op == "stat" {
            return Ok(s.metadata());
        }
        s.check(required(p, "revision")?)?;
        if p.get("localVersion").is_some() {
            ensure!(
                p["localVersion"] == json!(s.local),
                "Conflict: local version changed during review"
            );
        }
        match op {
            "restoreVersion" => {
                let id = required(p, "version")?;
                let bytes = versions::bytes(&db, &path, id)?;
                let tx = db.transaction()?;
                s.keep(&tx, &bytes, "restore", "Restored from history")?;
                tx.commit()?;
                Ok(Snapshot::load(&db, &path)?.metadata())
            }
            "discard" => {
                if !s.dirty && s.local.is_some() {
                    versions::release(&db, &path)?;
                }
                db.execute("DELETE FROM drafts WHERE path=?", [path.to_string_lossy()])?;
                Ok(json!(true))
            }
            "save" => {
                let dest = p["to"]
                    .as_str()
                    .map(|s| canonical(Path::new(s)))
                    .transpose()?
                    .unwrap_or_else(|| path.clone());
                let expected = if dest == path {
                    &s.base
                } else {
                    p["expected"].as_str().unwrap_or("")
                };
                ensure!(
                    dest != path || p["to"].is_null(),
                    "Use Replace Original for the current path"
                );
                s.save(&mut db, &dest, expected, p["replaceOriginal"] == true)?;
                Ok(Snapshot::load(&db, &dest)?.metadata())
            }
            "edit" => {
                let edits: Vec<Change> = serde_json::from_value(p["changes"].clone())?;
                let (bytes, _) = formats::apply(ext, &s.bytes, &edits)?;
                s.set_draft(&db, &bytes)?;
                Snapshot::load(&db, &path)?.opened()
            }
            _ => bail!("Unknown workspace operation {op}"),
        }
    }
}
pub fn list(path: &Path) -> Result<Value> {
    let mut files = vec![];
    for file in fs::read_dir(path)?.flatten() {
        let name = file.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name.starts_with("~$") {
            continue;
        }
        let ft = file.file_type()?;
        if ft.is_dir() || (ft.is_file() && formats::kind(&file.path()).is_ok()) {
            files.push(json!({"name":name,"path":file.path(),"folder":ft.is_dir()}));
        }
    }
    files.sort_by_cached_key(|e| {
        (
            e["folder"] != true,
            e["name"].as_str().unwrap().to_lowercase(),
        )
    });
    Ok(json!(files))
}

impl Store {
    /// MCP saves are always local. Publishing a version uses replace_original.
    pub(crate) fn shared_file(&self, op: &str, p: &Value) -> Result<Value> {
        let path = request_path(p)?;
        ensure!(
            self.dataset(&path, formats::kind(&path)?, &CancellationToken::new())?
                .is_none(),
            analytics::READ_ONLY
        );
        let mut db = self.db()?;
        let s = Snapshot::load(&db, &path)?;
        s.check(required(p, "revision")?)?;
        ensure!(!s.conflict, "Resolve the file conflict in Rowbin first");
        let root = Path::new(required(p, "root")?);
        let src = path.to_string_lossy();
        if matches!(op, "edit" | "save") {
            ensure!(s.kind != "pdf", "PDF content is read-only");
            let bytes = if op == "edit" {
                let changes: Vec<Change> = serde_json::from_value(p["changes"].clone())?;
                ensure!(
                    (1..=10000).contains(&changes.len()),
                    "Provide 1 to 10000 edits"
                );
                formats::apply(s.kind, &s.bytes, &changes)?.0
            } else {
                s.bytes.clone()
            };
            let tx = db.transaction()?;
            s.keep(&tx, &bytes, "mcp", "Saved by an MCP client")?;
            tx.commit()?;
            return Ok(Snapshot::load(&db, &path)?.metadata());
        }
        if op == "trash" {
            ensure!(
                !s.dirty && s.local.is_none(),
                "Publish or discard the working copy before moving to Trash"
            );
            let tx = db.transaction()?;
            if s.kind != "pdf" {
                versions::record(&tx, &path, &s.bytes, "mcp", "Before moving to Trash")?;
                versions::prune(&tx, &path)?;
            }
            tx.execute("DELETE FROM documents WHERE path=?", [&src])?;
            tx.execute("DELETE FROM recent WHERE path=?", [&src])?;
            tx.execute(
                "UPDATE proposals SET status='rejected' WHERE path=? AND status='pending'",
                [&src],
            )?;
            ensure!(disk_revision(&path)? == s.base, "File changed");
            #[cfg(not(target_os = "macos"))]
            {
                trash::delete(&path)?;
                ensure!(!path.try_exists()?, "Could not move file to Trash");
            }
            #[cfg(target_os = "macos")]
            {
                let result = std::process::Command::new("/usr/bin/trash")
                    .arg(&path)
                    .output()
                    .context("macOS Trash is unavailable")?;
                ensure!(
                    result.status.success() && !path.try_exists()?,
                    "Could not move file to Trash"
                );
            }
            tx.commit()?;
            return Ok(json!({"trashed":path}));
        }
        let dest = Path::new(required(p, "to")?);
        ensure!(
            dest.starts_with(root)
                && canonical(dest)? == dest
                && !dest.try_exists()?
                && !dest.is_symlink()
                && formats::kind(dest)? == s.kind,
            "Choose an unused destination in this folder with the same format"
        );
        ensure!(
            !has_working_copy(&db, dest)?,
            "A local working copy exists at that destination"
        );
        if op == "duplicate" {
            if s.kind == "pdf" {
                let bytes = read(&path)?;
                ensure!(hash(&bytes) == s.rev, "PDF changed");
                persist(dest, "", &bytes)?;
            } else {
                s.save(&mut db, dest, "", false)?;
            }
            return Ok(Snapshot::load(&db, dest)?.metadata());
        }
        ensure!(op == "move", "Unsupported action");
        let tx = db.transaction()?;
        let to = dest.to_string_lossy();
        ensure!(
            !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM versions WHERE path=?)",
                [&to],
                |r| r.get::<_, bool>(0)
            )?,
            "Destination has existing version history"
        );
        tx.execute(
            "INSERT INTO file_moves(src,dest,revision) VALUES(?,?,?)",
            params![src, to, s.rev],
        )?;
        tx.execute("DELETE FROM recent WHERE path=?", [&to])?;
        tx.execute("DELETE FROM documents WHERE path=?", [&to])?;
        for table in [
            "drafts",
            "local_heads",
            "versions",
            "proposals",
            "recent",
            "documents",
        ] {
            tx.execute(
                &format!("UPDATE {table} SET path=? WHERE path=?"),
                params![to, src],
            )?;
        }
        ensure!(disk_revision(&path)? == s.base, "Original changed");
        // Create without overwriting a concurrent file, then unlink the old name.
        fs::hard_link(&path, dest).context("Move must stay on the same volume")?;
        if let Err(e) = fs::remove_file(&path) {
            let _ = fs::remove_file(dest);
            return Err(e.into());
        }
        if let Err(e) = tx.commit() {
            if fs::hard_link(dest, &path).is_ok() {
                let _ = fs::remove_file(dest);
            }
            return Err(e.into());
        }
        Ok(json!({"from":path,"path":dest,"revision":s.rev}))
    }
}
