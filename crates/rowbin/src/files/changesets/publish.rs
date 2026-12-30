use super::{ChangeSet, Folder, Kind, Receipt, Status, load, validate};
use crate::{
    files,
    store::{FileStamp, Store, open_regular},
};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

// A step is constructed only by the local publisher. The move journal stores
// the same key so startup can record an already published move exactly once.
#[derive(Serialize, Deserialize)]
pub(in crate::files) struct Step {
    id: String,
    index: usize,
}
impl Step {
    pub(in crate::files) fn check(
        &self,
        db: &Connection,
        dest: &Path,
        file: Option<&Value>,
    ) -> Result<()> {
        let set = load(db, &self.id)?;
        let row = set.rows.get(self.index).context("Unknown operation")?;
        if let Some(owner) = &set.owner {
            owner.check(db)?;
        }
        ensure!(
            set.status == Status::Applying
                && row.selected
                && row.receipt.is_none()
                && dest == row.dest(),
            "Change set no longer active"
        );
        let parent = Folder::read(dest.parent().context("Missing destination folder")?)?;
        let expected = row.parent.as_ref().context("Missing approved parent")?;
        ensure!(
            Folder::read(&expected.path)? == *expected,
            "Destination folder changed"
        );
        if &parent != expected {
            ensure!(
                set.rows.iter().any(|r| r.kind == Kind::Mkdir
                    && r.path == parent.path
                    && r.receipt.as_ref().is_some_and(|done| done.folder == parent)),
                "Required folder was replaced"
            );
        }
        if row.kind == Kind::Move {
            let src = row.source.as_ref().context("Missing approved source")?;
            let state = file.context("Missing file state")?;
            ensure!(
                state["dirty"] == src.dirty
                    && state["localVersion"] == json!(src.local_version)
                    && state["path"] == json!(row.path),
                "Working copy changed during review"
            );
            ensure!(
                Folder::read(&src.parent.path)? == src.parent
                    && FileStamp::read(&open_regular(&row.path)?)?.revision() == src.stamp,
                "Source changed during review"
            );
        }
        ensure!(
            validate::warnings(db, row)? == row.warnings,
            "Project or sharing settings changed"
        );
        files::local::unused(db, dest)
    }

    fn record(&self, db: &Connection, revision: &str, stamp: String, folder: Folder) -> Result<()> {
        let mut set = load(db, &self.id)?;
        let row = set.rows.get_mut(self.index).context("Unknown operation")?;
        ensure!(row.receipt.is_none(), "Already published");
        row.receipt = Some(Receipt {
            revision: revision.into(),
            stamp,
            folder,
        });
        if let (Some(id), Some(i)) = (&set.undo_of, row.reverse_index) {
            let mut original = load(db, id)?;
            let target = original
                .rows
                .get_mut(i)
                .context("Original move unavailable")?;
            target.undone = true;
            if original.status == Status::Completed
                && !original
                    .rows
                    .iter()
                    .any(|r| r.kind == Kind::Move && r.receipt.is_some() && !r.undone)
            {
                original.transition(db, Status::Undone)?;
            } else {
                original.persist(db, original.version, original.status)?;
            }
        }
        set.persist(db, set.version, set.status)
    }
    pub(in crate::files) fn moved(
        &self,
        db: &Connection,
        revision: &str,
        stamp: FileStamp,
    ) -> Result<()> {
        let set = load(db, &self.id)?;
        let dest = set
            .rows
            .get(self.index)
            .context("Unknown operation")?
            .dest();
        self.record(
            db,
            revision,
            stamp.revision(),
            Folder::read(dest.parent().context("Missing folder")?)?,
        )
    }
    pub(in crate::files) fn created(&self, db: &Connection, path: &Path) -> Result<()> {
        self.record(db, "", String::new(), Folder::read(path)?)
    }
}
fn run(store: &Store, set: &ChangeSet, i: usize) -> Result<()> {
    let row = &set.rows[i];
    validate::paths(store, row)?;
    let wire = if row.kind == Kind::Move {
        "move"
    } else {
        "mkdir"
    };
    let spec = files::by_wire(wire).context("File operation unavailable")?;
    let mut request = json!({"op":wire,"path":row.path,"revision":row.revision,"to":row.to,"fileId":row.source.as_ref().map(|s|&s.file_id)});
    set.attach(&mut request);
    let scope = files::validate(store, spec, &request)?;
    let step = Step {
        id: set.id.clone(),
        index: i,
    };
    files::local::execute(store, &scope, spec.action, &request, Some(&step))?;
    Ok(())
}
pub(super) fn apply(store: &Store, set: &mut ChangeSet) -> Result<()> {
    set.recheck(store)?;
    ensure!(
        !set.needs_review,
        "Conflict: the review changed. Reload and save it before applying."
    );
    ensure!(
        set.rows.iter().any(|r| r.selected),
        "Select at least one operation"
    );
    for row in set.rows.iter().filter(|r| r.selected) {
        if let Some(reason) = &row.conflict {
            anyhow::bail!("Conflict: {reason}");
        }
    }
    // Claim this exact revision before making the first filesystem change.
    {
        let db = store.db()?;
        if let Some(owner) = &set.owner {
            owner.check(&db)?;
        }
        set.transition(&db, Status::Applying)?;
    }
    let mut error = None;
    for i in validate::order(set) {
        if set.rows[i].selected
            && let Err(e) = run(store, set, i)
        {
            error = Some(format!("Stopped at operation {}. {e:#}", i + 1));
            break;
        }
    }
    let db = store.db()?;
    *set = load(&db, &set.id)?;
    let status = if error.is_none() {
        Status::Completed
    } else {
        Status::Interrupted
    };
    set.error = error;
    set.transition(&db, status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::changesets::dispatch;
    use std::fs;

    #[test]
    fn a_new_working_copy_stops_publication_even_if_the_bytes_match() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let store = Store::start(&root)?;
        let operations: Vec<_> = (0..3)
            .map(|i| {
                let path = root.join(format!("{i}.txt"));
                fs::write(&path, "same").unwrap();
                json!({"type":"move","path":path,"to":root.join(format!("after-{i}.txt"))})
            })
            .collect();
        let plan = dispatch(
            &store,
            &json!({"action":"plan","plan":{"operations":operations}}),
        )?;
        // Simulate another client creating a draft between the first and
        // second moves. It has the same revision as the original.
        store.db()?.execute_batch(
            "CREATE TEMP TRIGGER start_draft AFTER UPDATE ON change_sets
             WHEN json_extract(NEW.summary,'$.status')='applying'
               AND json_extract(NEW.summary,'$.counts.completed')=1
             BEGIN
                INSERT INTO drafts(path,base,content,updated) VALUES(
                    json_extract(NEW.body,'$.rows[1].path'),json_extract(NEW.body,'$.rows[1].revision'),CAST('same' AS BLOB),0
                );
             END;"
        )?;
        let id = &plan["id"];
        let result = dispatch(
            &store,
            &json!({"action":"apply","id":id,"version":1,"confirm":true}),
        )?;
        assert_eq!(result["status"], "interrupted");
        assert_eq!(result["counts"]["completed"], 1);
        assert!(result["error"].as_str().unwrap().contains("operation 2"));
        assert!(root.join("after-0.txt").exists());
        assert!(root.join("1.txt").exists() && root.join("2.txt").exists());
        assert!(!root.join("after-1.txt").exists() && !root.join("after-2.txt").exists());
        store.db()?.execute_batch("DROP TRIGGER start_draft")?;
        let next = dispatch(&store, &json!({"action":"remaining","id":id}))?;
        assert_eq!(next["counts"]["total"], 2);
        assert_eq!(next["counts"]["conflicts"], 1);
        let back = dispatch(&store, &json!({"action":"undo","id":id}))?;
        assert_eq!(back["counts"]["total"], 1);
        assert_eq!(back["operations"][0]["to"], operations[0]["path"]);
        Ok(())
    }

    #[test]
    fn restart_reconciles_the_receipt_and_offers_only_unfinished_work() -> Result<()> {
        restart_after_rename(true)
    }

    #[test]
    fn restart_recognizes_the_last_approved_move_without_replaying_skipped_rows() -> Result<()> {
        restart_after_rename(false)
    }

    fn restart_after_rename(include_second: bool) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let store = Store::start(&root)?;
        let a = root.join("a.md");
        let b = root.join("b.md");
        let first = root.join("first.md");
        let last = root.join("last.md");
        fs::write(&a, "first")?;
        fs::write(&b, "second")?;
        let pending = dispatch(
            &store,
            &json!({"action":"plan","plan":{"operations":[
                {"type":"move","path":a,"to":first},
                {"type":"move","path":b,"to":last,"selected":include_second}
            ]}}),
        )?;
        let id = pending["id"].as_str().unwrap();
        let mut set = load(&*store.db()?, id)?;
        set.transition(&*store.db()?, Status::Applying)?;
        // Simulate process death directly after rename, before the history
        // and completion receipt can be committed.
        let step = Step {
            id: id.into(),
            index: 0,
        };
        store.db()?.execute(
            "INSERT INTO pending_moves(src,dest,revision,fingerprint,metadata_only,step)
             VALUES(?,?,?,?,0,?)",
            rusqlite::params![
                a.to_str(),
                first.to_str(),
                set.rows[0].revision,
                FileStamp::read(&open_regular(&a)?)?.fingerprint(),
                serde_json::to_string(&step)?
            ],
        )?;
        fs::rename(&a, &first)?;
        drop(store);
        let store = Store::start(&root)?;
        let recovered = dispatch(&store, &json!({"action":"show","id":id}))?;
        assert_eq!(recovered["counts"]["completed"], 1);
        assert!(first.exists() && b.exists() && !last.exists());
        if !include_second {
            assert_eq!(recovered["status"], "completed");
            assert_eq!(recovered["counts"]["skipped"], 1);
            assert!(recovered["error"].is_null());
            assert!(dispatch(&store, &json!({"action":"remaining","id":id})).is_err());
            let back = dispatch(&store, &json!({"action":"undo","id":id}))?;
            assert_eq!(back["counts"]["total"], 1);
            assert_eq!(back["counts"]["conflicts"], 0);
            assert_eq!(back["operations"][0]["to"], json!(a));
            return Ok(());
        }
        assert_eq!(recovered["status"], "interrupted");
        let next = dispatch(&store, &json!({"action":"remaining","id":id}))?;
        assert_eq!(next["status"], "pending");
        assert_eq!(next["counts"]["total"], 1);
        assert_eq!(next["operations"][0]["path"], json!(b));
        assert_eq!(
            next["id"],
            dispatch(&store, &json!({"action":"remaining","id":id}))?["id"]
        );
        assert!(b.exists() && !last.exists());
        Ok(())
    }
}
