//! Stable identity and a local change log. No background service consumes
//! these events and file contents never leave the machine through this API.
use super::{Authorization, Changes, Document, Event, FileKey, Session, Storage};
use crate::{
    links, sharing,
    store::{Snapshot, Store, now, request_path, required, uid},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde_json::Value;
use std::path::Path;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspace_identity(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS file_events(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, document TEXT NOT NULL, revision TEXT NOT NULL,
            action TEXT NOT NULL, created INTEGER NOT NULL);",
    )?;
    db.execute(
        "INSERT OR IGNORE INTO workspace_identity VALUES(1,?)",
        [uid()],
    )?;
    Ok(())
}
pub(crate) fn record(db: &Connection, path: &Path, revision: &str, action: &str) -> Result<String> {
    let id = links::document_id(db, path)?;
    record_event(db, &id, revision, action)?;
    Ok(id)
}

pub(crate) fn record_event(db: &Connection, id: &str, revision: &str, action: &str) -> Result<()> {
    db.execute(
        "INSERT INTO file_events(document,revision,action,created) VALUES(?,?,?,?)",
        params![id, revision, action, now()],
    )?;
    Ok(())
}

impl Store {
    pub(crate) fn session(&self, p: &Value) -> Result<Session> {
        let (actor, version) = if let Some(grant) = p["share"].as_str() {
            (
                grant.to_string(),
                Some(required(p, "shareVersion")?.to_owned()),
            )
        } else {
            ("local".into(), None)
        };
        Ok(Session {
            workspace: self.workspace_id.to_string(),
            actor,
            version,
        })
    }
    pub(crate) fn authorize_request(&self, p: &Value, session: &Session) -> Result<()> {
        ensure!(
            self.session(p)? == *session,
            "This session does not own the request"
        );
        if let Some(version) = &session.version {
            let grant = sharing::grant(self, &session.actor)?;
            ensure!(grant["version"] == *version, "Permission changed");
        }
        Ok(())
    }
}

// The owner can subscribe to local changes for presentation. MCP clients
// must never receive the unfiltered workspace event log.
impl Authorization for Store {
    fn authorize(&self, session: &Session) -> Result<()> {
        ensure!(
            session.workspace == self.workspace_id.as_ref()
                && session.actor == "local"
                && session.version.is_none(),
            "This operation requires the local workspace"
        );
        Ok(())
    }
}
impl Changes for Store {
    fn since(&self, session: &Session, after: Option<i64>) -> Result<(i64, Vec<Event>)> {
        self.authorize(session)?;
        let db = self.db()?;
        let Some(after) = after else {
            return Ok((
                db.query_row("SELECT coalesce(max(seq),0) FROM file_events", [], |r| {
                    r.get(0)
                })?,
                vec![],
            ));
        };
        let events=db.prepare("SELECT seq,document,action,revision FROM file_events WHERE seq>? ORDER BY seq LIMIT 256")?
            .query_map([after],|r|Ok(Event{seq:r.get(0)?,file_id:r.get(1)?,action:r.get(2)?,revision:r.get(3)?}))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((events.last().map_or(after, |e| e.seq), events))
    }
}

pub(crate) struct LocalFile<'a> {
    pub store: &'a Store,
    pub request: &'a Value,
}
impl LocalFile<'_> {
    pub fn key(&self, session: &Session) -> Result<FileKey> {
        self.authorize(session)?;
        let path = request_path(self.request)?;
        ensure!(path.is_file(), "Choose a regular file");
        Ok(FileKey {
            workspace: session.workspace.clone(),
            id: links::document(self.store, &path)?,
        })
    }
    fn check_key(&self, db: &Connection, file: &FileKey, path: &Path) -> Result<()> {
        ensure!(
            file.workspace == self.store.workspace_id.as_ref(),
            "File outside this workspace"
        );
        links::check_document(db, path, &file.id)
    }
}
impl Authorization for LocalFile<'_> {
    fn authorize(&self, session: &Session) -> Result<()> {
        self.store.authorize_request(self.request, session)?;
        let g = sharing::grant(self.store, &session.actor)?;
        let root = Path::new(required(&g, "root")?);
        ensure!(
            g["version"] == self.request["shareVersion"]
                && sharing::allowed(&g, "edit")
                && self.request["root"] == g["root"],
            "This connection cannot edit files"
        );
        let path = Path::new(required(self.request, "path")?);
        ensure!(
            path.starts_with(root) && request_path(self.request)? == path && !path.is_symlink(),
            "File location changed"
        );
        Ok(())
    }
}
impl Storage for LocalFile<'_> {
    fn read(&self, session: &Session, file: &FileKey) -> Result<Document> {
        self.authorize(session)?;
        let path = request_path(self.request)?;
        self.check_key(&*self.store.db()?, file, &path)?;
        let s = self.store.snapshot(&path)?;
        ensure!(s.dataset.is_none(), crate::analytics::READ_ONLY);
        ensure!(s.pdf.is_none(), "PDF content is read-only");
        ensure!(!s.conflict, "Resolve the file conflict in Rowbin first");
        Ok(Document {
            file: file.clone(),
            kind: s.kind.into(),
            revision: s.rev,
            bytes: s.bytes,
        })
    }
    fn commit(&self, session: &Session, base: &Document, bytes: &[u8]) -> Result<Value> {
        self.authorize(session)?;
        let path = request_path(self.request)?;
        let mut db = self.store.db()?;
        let tx = db.transaction()?;
        sharing::check_request(&tx, self.request)?;
        self.check_key(&tx, &base.file, &path)?;
        let s = Snapshot::load(&tx, &path)?;
        ensure!(
            s.rev == base.revision && !s.conflict,
            "Conflict: file changed while editing"
        );
        s.keep(&tx, bytes, "mcp", "Saved by an MCP client")?;
        let meta = Snapshot::load(&tx, &path)
            .context("Cannot read saved version")?
            .metadata();
        tx.commit()?;
        Ok(meta)
    }
}
