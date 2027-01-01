//! Immutable local versions. The recovery draft is a separate, mutable layer.
//! Protect both the active version and the disk revision on which it was based.
use crate::{
    formats,
    store::{hash, now, required, uid},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

mod compare;
mod content;
#[cfg(test)]
mod storage_tests;
use content::usage;

// Preview 8 introduced the move journal step, preview 9 chunked history.
// Both need an upgrade so older builds cannot open a combined workspace.
pub const SCHEMA: i64 = 10;
const DEFAULT_COUNT: i64 = 10;
const BYTES: i64 = 2_000_000_000;

fn validate_limit(value: &Value) -> Result<i64> {
    value
        .as_i64()
        .filter(|n| (2..=1000).contains(n))
        .context("Choose a whole number of versions from 2 to 1,000")
}

// Saves and restores already hold the profile lock. Read through the same
// connection so the advertised and enforced limits come from one policy.
pub fn limit(db: &Connection) -> Result<i64> {
    let value: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE name='versionHistoryLimit'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    match value {
        Some(value) => validate_limit(&serde_json::from_str(&value)?),
        None => Ok(DEFAULT_COUNT),
    }
}

pub fn set_limit(db: &Connection, request: &Value) -> Result<Value> {
    let count = validate_limit(&request["value"])?;
    let previous = limit(db)?;
    if let Some(expected) = request.get("previous") {
        ensure!(
            expected == previous,
            "Version history settings changed. Reopen Settings and try again."
        );
    }
    db.execute(
        "INSERT OR REPLACE INTO settings(name,value) VALUES('versionHistoryLimit',?)",
        [count.to_string()],
    )?;
    let mut result = json!({"limit":count,"previous":previous});
    if count < previous {
        result["warning"] =
            json!("Older unprotected versions will be removed the next time each file is saved.");
    }
    Ok(result)
}

pub fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS version_content(
            digest TEXT PRIMARY KEY, body BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS versions(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, path TEXT NOT NULL,
            digest TEXT NOT NULL REFERENCES version_content(digest), created INTEGER NOT NULL,
            origin TEXT NOT NULL, description TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS versions_by_file ON versions(path,seq);
        CREATE INDEX IF NOT EXISTS versions_by_digest ON versions(digest);
        CREATE TABLE IF NOT EXISTS local_heads(
            path TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES versions(id), base TEXT NOT NULL);",
    )?;
    content::migrate(db)?;
    db.pragma_update(None, "user_version", SCHEMA)?;
    Ok(())
}

pub struct Head {
    pub id: String,
    pub base: String,
    pub digest: String,
}
pub fn head(db: &Connection, path: &Path) -> Result<Option<Head>> {
    Ok(db.query_row("SELECT h.id,h.base,v.digest FROM local_heads h JOIN versions v ON h.id=v.id WHERE h.path=?",
        [path.to_string_lossy()], |row| Ok(Head{id:row.get(0)?,base:row.get(1)?,digest:row.get(2)?})).optional()?)
}
pub fn bytes(db: &Connection, path: &Path, id: &str) -> Result<Vec<u8>> {
    let digest: String = db
        .query_row(
            "SELECT digest FROM versions WHERE path=? AND id=?",
            params![path.to_string_lossy(), id],
            |row| row.get(0),
        )
        .optional()?
        .context("Version not found for this document")?;
    let body = content::read(db, &digest)?;
    ensure!(hash(&body) == digest, "Stored version is damaged");
    Ok(body)
}

/// Store each byte sequence once, even when a previous revision is restored.
pub fn record(
    db: &Connection,
    path: &Path,
    body: &[u8],
    origin: &str,
    description: &str,
) -> Result<String> {
    let path = path.to_string_lossy();
    let digest = hash(body);
    content::put(db, &digest, body)?;
    let previous: Option<(String, String)> = db
        .query_row(
            "SELECT id,digest FROM versions WHERE path=? ORDER BY seq DESC LIMIT 1",
            [&path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((id, d)) = previous
        && d == digest
        && origin != "restore"
    {
        return Ok(id);
    }
    let id = uid();
    db.execute(
        "INSERT INTO versions(id,path,digest,created,origin,description) VALUES(?,?,?,?,?,?)",
        params![id, path, digest, now(), origin, description],
    )?;
    Ok(id)
}

pub fn activate(db: &Connection, path: &Path, id: &str, base: &str) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO local_heads(path,id,base) VALUES(?,?,?)",
        params![path.to_string_lossy(), id, base],
    )?;
    db.execute("DELETE FROM drafts WHERE path=?", [path.to_string_lossy()])?;
    prune(db, path)
}
pub fn release(db: &Connection, path: &Path) -> Result<()> {
    db.execute(
        "DELETE FROM local_heads WHERE path=?",
        [path.to_string_lossy()],
    )?;
    Ok(())
}

pub fn prune(db: &Connection, path: &Path) -> Result<()> {
    trim(db, path, limit(db)?, BYTES)
}

// An overwrite backs up the old bytes in a separate transaction. Only
// enforce a reduced history depth once the actual save can commit.
pub fn reserve_backup(db: &Connection, path: &Path) -> Result<()> {
    enforce_budget(db, path, BYTES)
}

const ELIGIBLE: &str = "pinned=0 AND id NOT IN (SELECT id FROM local_heads)
    AND seq NOT IN (SELECT max(v.seq) FROM versions v JOIN local_heads h
        ON v.path=h.path AND v.digest=h.base GROUP BY v.path)
    AND seq NOT IN (SELECT max(v.seq) FROM versions v JOIN drafts d
        ON v.path=d.path AND v.digest=d.base GROUP BY v.path)";

fn trim(db: &Connection, path: &Path, count: i64, max_bytes: i64) -> Result<()> {
    db.execute(
        &format!(
            "DELETE FROM versions WHERE path=?1 AND {ELIGIBLE} AND seq NOT IN
             (SELECT seq FROM versions WHERE path=?1 ORDER BY seq DESC LIMIT ?2)"
        ),
        params![path.to_string_lossy(), count],
    )?;
    enforce_budget(db, path, max_bytes)
}

fn enforce_budget(db: &Connection, path: &Path, max_bytes: i64) -> Result<()> {
    // Always protect the input and output of this save while pruning. A failed
    // storage reservation aborts the transaction before the file is touched.
    if usage(db)? <= max_bytes {
        return Ok(());
    }
    let mut evict = db.prepare(&format!(
        "DELETE FROM versions WHERE seq=(
            SELECT seq FROM versions WHERE {ELIGIBLE} AND seq NOT IN
                (SELECT seq FROM versions WHERE path=? ORDER BY seq DESC LIMIT 2)
            ORDER BY seq LIMIT 1)"
    ))?;
    while usage(db)? > max_bytes {
        ensure!(
            evict.execute([path.to_string_lossy()])? == 1,
            "Version storage is full. Unpin older versions or export a copy."
        );
    }
    Ok(())
}

pub fn list(db: &Connection, path: &Path) -> Result<Value> {
    let active = head(db, path)?.map(|h| h.id);
    let mut q = db.prepare(
        "SELECT id,digest,created,origin,description,pinned,coalesce(raw_size,length(body))
          FROM versions JOIN version_content USING(digest) WHERE path=? ORDER BY seq DESC",
    )?;
    let versions=q.query_map([path.to_string_lossy()],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"revision":r.get::<_,String>(1)?,
        "created":r.get::<_,i64>(2)?,"origin":r.get::<_,String>(3)?,
        "description":r.get::<_,String>(4)?,"pinned":r.get::<_,bool>(5)?,"size":r.get::<_,i64>(6)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"versions":versions,"active":active,"usedBytes":usage(db)?,"limitBytes":BYTES,"limit":limit(db)?}),
    )
}

pub fn pin(db: &Connection, path: &Path, p: &Value) -> Result<Value> {
    let id = required(p, "version")?;
    let pinned = p["pinned"]
        .as_bool()
        .context("Choose whether to pin this version")?;
    ensure!(
        db.execute(
            "UPDATE versions SET pinned=? WHERE id=? AND path=?",
            params![pinned, id, path.to_string_lossy()]
        )? == 1,
        "Version not found for this document"
    );
    Ok(json!({"id":id,"pinned":pinned}))
}

pub fn diff(
    db: &Connection,
    path: &Path,
    p: &Value,
    current: Option<Vec<u8>>,
) -> Result<(Vec<u8>, Vec<u8>)> {
    let before = bytes(db, path, required(p, "from")?)?;
    let after = match current {
        Some(body) => body,
        None => bytes(db, path, required(p, "to")?)?,
    };
    Ok((before, after))
}
pub fn compare(path: &Path, pair: (Vec<u8>, Vec<u8>), p: &Value) -> Result<Value> {
    compare::diff(formats::kind(path)?, &pair.0, &pair.1, p)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    #[test]
    fn deduplication_bounds_and_protected_versions() -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::start(root.path())?;
        let mut db = store.db()?;
        let path = root.path().join("file.txt");
        let other = root.path().join("other.txt");
        let a = record(&db, &path, b"alpha", "original", "Original")?;
        record(&db, &other, b"alpha", "manual", "Copy")?;
        assert_eq!(usage(&db)?, 5);
        pin(&db, &path, &json!({"version":a,"pinned":true}))?;
        let b = record(&db, &path, b"active", "agent", "Current")?;
        activate(&db, &path, &b, &hash(b"alpha"))?;
        for i in 0..34 {
            record(
                &db,
                &path,
                format!("v{i:02}").as_bytes(),
                "manual",
                "Version",
            )?;
            prune(&db, &path)?;
        }
        assert_eq!(
            list(&db, &path)?["versions"].as_array().unwrap().len(),
            DEFAULT_COUNT as usize + 2
        );
        trim(&db, &path, DEFAULT_COUNT, 17)?;
        assert_eq!(usage(&db)?, 17);
        assert_eq!(bytes(&db, &path, &a)?, b"alpha");
        assert_eq!(bytes(&db, &path, &b)?, b"active");
        let tx = db.transaction()?;
        assert!(trim(&tx, &path, DEFAULT_COUNT, 10).is_err());
        tx.rollback()?;
        Ok(())
    }
    #[test]
    fn publish_after_many_local_saves_keeps_a_recoverable_original() -> Result<()> {
        let root = tempfile::tempdir()?;
        let file = root.path().canonicalize()?.join("Work.txt");
        std::fs::write(&file, b"original")?;
        let store = Store::start(root.path())?;
        let original = store.snapshot(&file)?;
        {
            let db = store.db()?;
            let base = record(&db, &file, &original.bytes, "original", "Initial")?;
            activate(&db, &file, &base, &original.rev)?;
            for i in 0..38 {
                let id = record(
                    &db,
                    &file,
                    format!("Revision {i}").as_bytes(),
                    "manual",
                    "Saved locally",
                )?;
                activate(&db, &file, &id, &original.rev)?;
            }
        }
        let s = store.snapshot(&file)?;
        assert!(s.local.is_some());
        assert_eq!(std::fs::read(&file)?, b"original");
        let result = store.files(
            "save",
            &json!({"path":file,"revision":s.rev,"localVersion":s.local,"replaceOriginal":true}),
        )?;
        assert!(result["localVersion"].is_null());
        assert_eq!(std::fs::read(&file)?, b"Revision 37");
        let db = store.db()?;
        let history = list(&db, &file)?;
        assert_eq!(
            history["versions"].as_array().unwrap().len(),
            DEFAULT_COUNT as usize
        );
        assert_eq!(history["versions"][1]["revision"], original.rev);
        Ok(())
    }

    #[test]
    fn existing_profiles_without_feature_settings_skip_onboarding() -> Result<()> {
        let root = tempfile::tempdir()?;
        let store = Store::start(root.path())?;
        assert_eq!(
            store.setting("workspaceFeatures")?,
            json!({"onboarded":false})
        );
        // Simulate an empty profile created by a build before workspace setup.
        store
            .db()?
            .execute("DELETE FROM settings WHERE name='workspaceFeatures'", [])?;
        drop(store);
        let reopened = Store::start(root.path())?;
        assert!(reopened.setting("workspaceFeatures")?.is_null());
        Ok(())
    }

    #[test]
    fn preview_profiles_upgrade_to_both_change_sets_and_chunked_history() -> Result<()> {
        for schema in [8, 9] {
            let root = tempfile::tempdir()?;
            let file = root.path().join("workspace.sqlite3");
            let db = Connection::open(&file)?;
            // The change-set preview already has a journal step. The history
            // preview has chunked content and the earlier move journal.
            db.execute_batch(
                "CREATE TABLE pending_moves(
                src TEXT PRIMARY KEY, dest TEXT UNIQUE NOT NULL, revision TEXT NOT NULL,
                fingerprint TEXT NOT NULL, metadata_only INTEGER NOT NULL
            )",
            )?;
            if schema == 8 {
                db.execute_batch("ALTER TABLE pending_moves ADD COLUMN step TEXT")?;
                db.execute_batch(
                    "CREATE TABLE version_content(
                    digest TEXT PRIMARY KEY, body BLOB NOT NULL
                )",
                )?;
            } else {
                migrate(&db)?;
            }
            db.pragma_update(None, "user_version", schema)?;
            drop(db);
            let store = Store::start(root.path())?;
            let db = store.db()?;
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
                10
            );
            db.prepare("SELECT step FROM pending_moves")?;
            db.prepare("SELECT body FROM change_sets")?;
            db.prepare("SELECT raw_size, parts FROM version_content")?;
            db.prepare("SELECT chunk FROM version_parts")?;
        }
        Ok(())
    }

    #[test]
    fn unsupported_profiles_are_left_untouched() -> Result<()> {
        let root = tempfile::tempdir()?;
        let file = root.path().join("workspace.sqlite3");
        let db = Connection::open(&file)?;
        for schema in [SCHEMA + 1, 99] {
            db.pragma_update(None, "user_version", schema)?;
            assert!(Store::start(root.path()).is_err());
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))?,
                schema
            );
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE type='table'",
                    [],
                    |row| row.get::<_, i64>(0)
                )?,
                0
            );
        }
        Ok(())
    }
    #[test]
    fn upgrade_preserves_custom_guidance_without_importing_builtins_twice() -> Result<()> {
        let root = tempfile::tempdir()?;
        let old = Connection::open(root.path().join("workspace.sqlite3"))?;
        old.execute_batch("PRAGMA user_version=5; CREATE TABLE settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);")?;
        let skills = json!([
            {"name":"Reconcile","enabled":true,"instructions":"Use cents.","description":"Amounts"},
            {"name":"Archived","enabled":false,"instructions":"Keep me."}
        ]);
        old.execute(
            "INSERT INTO settings VALUES('skills',?)",
            [skills.to_string()],
        )?;
        drop(old);
        let store = Store::start(root.path())?;
        let templates = store.setting("templates")?;
        assert_eq!(templates.as_array().map(Vec::len), Some(2));
        assert_eq!(templates[0]["instructions"], "Use cents.");
        assert_eq!(templates[0]["context"], "any");
        assert_eq!(templates[1]["enabled"], false);
        store.set("templates", &json!([]))?;
        drop(store);
        assert_eq!(Store::start(root.path())?.setting("templates")?, json!([]));
        Ok(())
    }
    #[test]
    fn upgrade_keeps_existing_draft_and_history() -> Result<()> {
        let root = tempfile::tempdir()?;
        let file = root.path().canonicalize()?.join("Draft.txt");
        std::fs::write(&file, b"disk")?;
        let old = Connection::open(root.path().join("workspace.sqlite3"))?;
        old.execute_batch("PRAGMA user_version=1; CREATE TABLE drafts(path TEXT PRIMARY KEY,base TEXT NOT NULL,content BLOB NOT NULL,updated INTEGER NOT NULL);")?;
        old.execute(
            "INSERT INTO drafts VALUES(?,?,?,1)",
            params![file.to_string_lossy(), hash(b"disk"), b"unsaved"],
        )?;
        drop(old);
        let store = Store::start(root.path())?;
        let s = store.snapshot(&file)?;
        assert_eq!(s.bytes, b"unsaved");
        store.files("save", &json!({"path":file,"revision":s.rev}))?;
        drop(store);
        let reopened = Store::start(root.path())?;
        assert_eq!(
            reopened.files("versions", &json!({"path":file}))?["versions"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        Ok(())
    }
}
