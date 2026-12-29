use super::{query, store::*};
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::fs;
use tempfile::tempdir;

#[test]
fn revisions_drafts_recovery_and_conflicts() -> Result<()> {
    let tmp = tempdir()?;
    let path = tmp.path().canonicalize()?.join("note.md");
    fs::write(&path, "one")?;
    let db = Store::start(tmp.path())?;
    let base = db.files("open", &json!({"path":path}))?;
    let change = json!([{"type":"replaceText","find":"one","value":"two"}]);
    let id = db.propose(&path, base["revision"].as_str().unwrap(), &change, None)?;
    assert_eq!(fs::read_to_string(&path)?, "one");
    let draft = db.files(
        "draft",
        &json!({"path":path,"revision":base["revision"],"data":STANDARD.encode("three")}),
    )?;
    assert!(db.decide(id["id"].as_str().unwrap(), true, true).is_err());
    drop(db);
    let db = Store::start(tmp.path())?;
    assert_eq!(db.snapshot(&path)?.bytes, b"three");
    fs::write(&path, "outside")?;
    assert!(
        db.files("save", &json!({"path":path,"revision":draft["revision"]}))
            .is_err()
    );
    let copy = tmp.path().canonicalize()?.join("copy.md");
    db.files(
        "save",
        &json!({"path":path,"revision":draft["revision"],"to":copy}),
    )?;
    assert_eq!(fs::read_to_string(&path)?, "outside");
    assert_eq!(fs::read_to_string(&copy)?, "three");
    Ok(())
}

#[test]
fn proposal_decision_is_single_use_and_never_autosaves() -> Result<()> {
    let tmp = tempdir()?;
    let path = tmp.path().canonicalize()?.join("input.csv");
    fs::write(&path, "A,B\n1,2\n")?;
    let db = Store::start(tmp.path())?;
    let rev = db.snapshot(&path)?.rev;
    let proposal = db.propose(
        &path,
        &rev,
        &json!([{"type":"setCell","cell":"B2","value":"9"}]),
        None,
    )?;
    let id = proposal["id"].as_str().unwrap();
    db.decide(id, true, false)?;
    assert!(db.decide(id, true, true).is_err());
    assert_eq!(fs::read_to_string(&path)?, "A,B\n1,2\n");
    let s = db.snapshot(&path)?;
    assert_eq!(s.bytes, b"A,B\n1,9\n");
    db.files("save", &json!({"path":path,"revision":s.rev}))?;
    assert_eq!(fs::read_to_string(&path)?, "A,B\n1,2\n");
    db.files(
        "save",
        &json!({"path":path,"revision":s.rev,"replaceOriginal":true}),
    )?;
    assert_eq!(fs::read_to_string(path)?, "A,B\n1,9\n");
    Ok(())
}

#[test]
fn sql_is_bounded_and_uses_selected_content() -> Result<()> {
    let tmp = tempdir()?;
    let path = tmp.path().canonicalize()?.join("sales.csv");
    fs::write(&path, "ID,Price\n001,20\n002,30\n")?;
    let db = Store::start(tmp.path())?;
    let query = |sql: &str| query::run(&db, &json!({"path":path,"sql":sql}));
    assert_eq!(
        query("SELECT min(ID),sum(Price) FROM data")?["rows"][0],
        json!(["001", 50])
    );
    for sql in [
        "DROP TABLE data",
        "ATTACH 'x' AS y",
        "PRAGMA database_list",
        "SELECT * FROM sqlite_master",
        "SELECT load_extension('bad')",
        "SELECT 1; DELETE FROM data",
    ] {
        assert!(query(sql).is_err(), "{sql}");
    }
    Ok(())
}

#[test]
fn a_missing_original_before_first_flush_is_recoverable() -> Result<()> {
    let tmp = tempdir()?;
    let path = tmp.path().canonicalize()?.join("deleted.txt");
    fs::write(&path, "original")?;
    let db = Store::start(tmp.path())?;
    let rev = db.snapshot(&path)?.rev;
    fs::remove_file(&path)?;
    let p =
        json!({"path":path, "revision":rev, "base":rev, "data":STANDARD.encode("important edits")});
    let draft = db.files("draft", &p)?;
    assert_eq!(draft["conflict"], true);
    assert!(db.files("draft", &p).is_err());
    let info = json!({"path":path,"revision":draft["revision"]});
    assert!(db.files("save", &info).is_err());
    assert!(db.files("reload", &info).is_err());
    fs::write(&path, b"\0binary")?;
    assert!(db.files("reload", &info).is_err());
    drop(db);
    let db = Store::start(tmp.path())?;
    assert_eq!(db.snapshot(&path)?.bytes, b"important edits");
    fs::write(&path, "outside edits")?;
    let loaded = db.files("reload", &info)?;
    assert_eq!(loaded["dirty"], false);
    assert_eq!(db.snapshot(&path)?.bytes, b"outside edits");
    Ok(())
}
