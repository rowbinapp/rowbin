use super::*;
use crate::store::Store;
use std::fs;

fn data(len: usize) -> Vec<u8> {
    let mut x = 0x1234_5678u32;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        })
        .collect()
}

fn check_usage(db: &Connection) -> Result<i64> {
    let (size, orphans, broken): (i64, i64, i64) = db.query_row(
        "SELECT
            (SELECT coalesce(sum(length(body)),0) FROM version_content) +
            (SELECT coalesce(sum(length(body)),0) FROM version_chunks) +
            (SELECT coalesce(sum(length(chunk)),0) FROM version_parts),
            (SELECT count(*) FROM version_chunks c WHERE NOT EXISTS
                (SELECT 1 FROM version_parts p WHERE p.chunk=c.digest)) +
            (SELECT count(*) FROM version_content c WHERE NOT EXISTS
                (SELECT 1 FROM versions v WHERE v.digest=c.digest)),
            (SELECT count(*) FROM pragma_foreign_key_check)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    assert_eq!((usage(db)?, orphans, broken), (size, 0, 0));
    Ok(size)
}

#[test]
fn legacy_snapshots_stay_in_place_until_their_last_reference_expires() -> Result<()> {
    let root = tempfile::tempdir()?;
    let file = root.path().join("old.txt");
    let old = Connection::open(root.path().join("workspace.sqlite3"))?;
    old.execute_batch(
        "PRAGMA user_version=7;
         CREATE TABLE version_content(digest TEXT PRIMARY KEY, body BLOB NOT NULL);
         CREATE TABLE versions(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, path TEXT NOT NULL,
            digest TEXT NOT NULL REFERENCES version_content(digest), created INTEGER NOT NULL,
            origin TEXT NOT NULL, description TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0);",
    )?;
    let original = vec![b'Q'; 200_000];
    let digest = hash(&original);
    old.execute(
        "INSERT INTO version_content VALUES(?,?)",
        params![digest, original],
    )?;
    old.execute(
        "INSERT INTO versions(id,path,digest,created,origin,description)
         VALUES('legacy',?,?,1,'manual','Old')",
        params![file.to_string_lossy(), digest],
    )?;
    drop(old);
    let store = Store::start(root.path())?;
    {
        let db = store.db()?;
        assert_eq!(check_usage(&db)?, 200_000);
        assert_eq!(record(&db, &file, &original, "manual", "Same")?, "legacy");
        assert_eq!(bytes(&db, &file, "legacy")?, original);
        assert!(db.query_row(
            "SELECT raw_size IS NULL AND body=? FROM version_content",
            [&original],
            |row| row.get::<_, bool>(0)
        )?);
        record(&db, &file, &[b'R'; 200_000], "manual", "New")?;
    }
    drop(store);
    let reopened = Store::start(root.path())?;
    let db = reopened.db()?;
    let total = check_usage(&db)?;
    assert!((200_000..210_000).contains(&total));
    assert_eq!(bytes(&db, &file, "legacy")?, original);
    record(&db, &file, b"last", "manual", "Last")?;
    trim(&db, &file, 2, BYTES)?;
    assert_eq!(check_usage(&db)?, total - 200_000 + 4);
    Ok(())
}

#[test]
fn reducing_the_limit_waits_for_a_successful_save_even_after_backup() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().canonicalize()?.join("work.txt");
    fs::write(&path, "disk")?;
    let store = Store::start(root.path())?;
    {
        let db = store.db()?;
        for bytes in [b"one", b"two", b"old"] {
            record(&db, &path, bytes, "manual", "Saved")?;
        }
        set_limit(&db, &json!({"value":2}))?;
        db.execute_batch(
            "CREATE TEMP TRIGGER interrupt BEFORE INSERT ON versions WHEN NEW.origin='manual'
             BEGIN SELECT RAISE(ABORT,'interrupted'); END;",
        )?;
    }
    let draft = store.files(
        "edit",
        &json!({
            "path":path, "revision":hash(b"disk"), "changes":[{"type":"appendText","value":"!"}]
        }),
    )?;
    let save = json!({"path":path, "revision":draft["revision"]});
    assert!(
        store
            .files("save", &save)
            .unwrap_err()
            .to_string()
            .contains("interrupted")
    );
    assert_eq!(fs::read(&path)?, b"disk");
    assert!(store.snapshot(&path)?.dirty);
    {
        let db = store.db()?;
        assert_eq!(list(&db, &path)?["versions"].as_array().unwrap().len(), 4);
        assert_eq!(check_usage(&db)?, 13);
        db.execute_batch("DROP TRIGGER interrupt")?;
    }
    store.files("save", &save)?;
    let db = store.db()?;
    let history = list(&db, &path)?;
    assert_eq!(history["versions"].as_array().unwrap().len(), 2);
    assert_eq!(history["versions"][1]["revision"], hash(b"disk"));
    assert_eq!(check_usage(&db)?, 9);
    Ok(())
}

#[test]
fn localized_edits_and_duplicates_share_chunks_without_depending_on_older_versions() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::start(root.path())?;
    let path = root.path().join("first.txt");
    let copy = root.path().join("copy.txt");
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let original = data(1024 * 1024);
    let first = record(&tx, &path, &original, "manual", "First")?;
    let initial = check_usage(&tx)?;
    assert!(initial >= original.len() as i64);
    let mut edited = original.clone();
    edited.splice(16..16, *b"new line\n");
    edited.drain(500_000..500_003);
    let second = record(&tx, &path, &edited, "manual", "Moved bytes")?;
    assert_eq!(record(&tx, &path, &edited, "manual", "No change")?, second);
    let shared = check_usage(&tx)?;
    assert!(shared < initial + 256 * 1024);
    let duplicate = record(&tx, &copy, &edited, "manual", "Copy")?;
    assert_eq!(check_usage(&tx)?, shared);
    assert!(bytes(&tx, &path, &duplicate).is_err());
    assert_eq!(bytes(&tx, &path, &first)?, original);
    let third = record(&tx, &path, b"replacement", "manual", "Replace")?;
    trim(&tx, &path, 2, BYTES)?;
    assert!(bytes(&tx, &path, &first).is_err());
    assert_eq!(bytes(&tx, &path, &second)?, edited);
    assert!(check_usage(&tx)? < shared);
    let restored = record(&tx, &path, b"replacement", "restore", "Restore")?;
    assert_ne!(third, restored);
    trim(&tx, &path, 2, BYTES)?;
    assert!(bytes(&tx, &path, &second).is_err());
    assert_eq!(bytes(&tx, &copy, &duplicate)?, edited);
    trim(&tx, &path, 2, 11)?;
    assert_eq!(check_usage(&tx)?, 11);
    assert!(bytes(&tx, &copy, &duplicate).is_err());
    tx.commit()?;
    Ok(())
}

#[test]
fn empty_inline_and_repeated_chunks_round_trip_after_restart() -> Result<()> {
    let root = tempfile::tempdir()?;
    let file = root.path().join("versions.txt");
    let store = Store::start(root.path())?;
    let mut ids = vec![];
    let bodies = [
        vec![],
        b"short".to_vec(),
        vec![b'B'; 4096],
        data(4097),
        vec![b'A'; 1024 * 1024 + 1],
    ];
    {
        let db = store.db()?;
        for body in &bodies {
            ids.push(record(&db, &file, body, "manual", "Saved")?);
        }
        assert!(check_usage(&db)? < 8192);
        let counts: (i64, i64) = db.query_row(
            "SELECT count(*), count(distinct chunk) FROM version_parts WHERE content=?",
            [hash(&bodies[4])],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert!(counts.0 > counts.1);
    }
    drop(store);
    let reopened = Store::start(root.path())?;
    let db = reopened.db()?;
    let list = list(&db, &file)?;
    for (i, body) in bodies.iter().enumerate() {
        assert_eq!(list["versions"][bodies.len() - i - 1]["size"], body.len());
        assert_eq!(&bytes(&db, &file, &ids[i])?, body);
    }
    record(&db, &file, b"one", "manual", "New")?;
    record(&db, &file, b"two", "manual", "New")?;
    trim(&db, &file, 2, BYTES)?;
    assert_eq!(check_usage(&db)?, 6);
    Ok(())
}

#[test]
fn interrupted_writes_and_full_storage_leave_all_protected_data_readable() -> Result<()> {
    let root = tempfile::tempdir()?;
    let store = Store::start(root.path())?;
    let path = root.path().join("protected.txt");
    let draft = root.path().join("draft.txt");
    let other = root.path().join("other.txt");
    let mut db = store.db()?;
    let base = data(200_000);
    let original = record(&db, &path, &base, "original", "On disk")?;
    let mut local = base.clone();
    local[17] ^= 1;
    let active = record(&db, &path, &local, "manual", "Active")?;
    activate(&db, &path, &active, &hash(&base))?;
    let backing = record(&db, &draft, &local, "original", "Base")?;
    db.execute(
        "INSERT INTO drafts VALUES(?,?,?,1)",
        params![draft.to_str(), hash(&local), b"unsaved"],
    )?;
    let keep = record(&db, &other, b"pin", "manual", "Keep")?;
    pin(&db, &other, &json!({"version":keep,"pinned":true}))?;
    let space = check_usage(&db)?;
    let expendable = record(&db, &other, b"unprotected", "manual", "Older")?;
    let before = check_usage(&db)?;
    {
        let tx = db.transaction()?;
        record(&tx, &other, &data(300_000), "manual", "New")?;
        record(&tx, &other, b"last", "manual", "New")?;
        assert!(trim(&tx, &other, 2, space).is_err());
        assert!(bytes(&tx, &other, &expendable).is_err());
        // Drop the unfinished transaction, including cascaded deletions.
    }
    assert_eq!(check_usage(&db)?, before);
    assert_eq!(bytes(&db, &other, &expendable)?, b"unprotected");
    trim(&db, &root.path().join("next.txt"), 2, space)?;
    assert_eq!(check_usage(&db)?, space);
    assert_eq!(bytes(&db, &path, &original)?, base);
    assert_eq!(bytes(&db, &path, &active)?, local);
    assert_eq!(bytes(&db, &draft, &backing)?, local);
    assert_eq!(bytes(&db, &other, &keep)?, b"pin");
    Ok(())
}

#[test]
fn damaged_content_cannot_be_restored_or_used_as_a_backup() -> Result<()> {
    let root = tempfile::tempdir()?;
    let file = root.path().canonicalize()?.join("data.txt");
    let store = Store::start(root.path())?;
    let original = vec![b'X'; 200_000];
    fs::write(&file, &original)?;
    let mut db = store.db()?;
    let id = record(&db, &file, &original, "manual", "Saved")?;
    for invalid in [
        "UPDATE version_chunks SET body=X'1234'",
        "UPDATE version_chunks SET raw_size=65537",
        "UPDATE version_content SET raw_size=67108865",
        "UPDATE version_content SET parts=1",
        "DELETE FROM version_parts WHERE ordinal=0",
        "UPDATE version_parts SET ordinal=999 WHERE ordinal=1",
        "UPDATE version_chunks SET body=zeroblob(raw_size)",
        "UPDATE version_chunks SET body=CAST(body || X'00' AS BLOB)",
    ] {
        let tx = db.transaction()?;
        tx.execute(invalid, [])?;
        assert!(bytes(&tx, &file, &id).is_err(), "{invalid}");
    }
    db.execute("UPDATE version_chunks SET body=X'FF'", [])?;
    drop(db);
    let rev = hash(&original);
    let changed = store.files(
        "edit",
        &json!({"path":file,"revision":rev,"changes":[{"type":"appendText","value":"draft"}]}),
    )?;
    for op in ["restoreVersion", "save"] {
        let result = store.files(
            op,
            &json!({"path":file,"revision":changed["revision"],"version":id}),
        );
        assert!(result.unwrap_err().to_string().contains("damaged"));
        assert_eq!(fs::read(&file)?, original);
        assert!(store.snapshot(&file)?.dirty);
    }
    Ok(())
}
