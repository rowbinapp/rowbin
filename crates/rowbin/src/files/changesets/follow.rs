//! Reverse only recorded moves, never new files at an old path. A reverse
//! proposal is a local recovery action even if the original grant is gone.
use super::{ChangeSet, Kind, Row, Status, load, validate};
use crate::store::{Store, now, uid};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension};

fn existing(db: &Connection, id: &str) -> Result<Option<ChangeSet>> {
    let pending: Option<String> = db
        .query_row(
            "SELECT id FROM change_sets WHERE json_extract(summary,'$.undoOf')=?
             AND json_extract(summary,'$.status') IN ('pending','applying')",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    pending.map(|key| load(db, &key)).transpose()
}

pub(super) fn undo(store: &Store, id: &str) -> Result<ChangeSet> {
    let original = load(&*store.db()?, id)?;
    ensure!(
        original.undo_of.is_none()
            && matches!(original.status, Status::Completed | Status::Interrupted),
        "Choose a completed or interrupted set of moves"
    );
    if let Some(set) = existing(&*store.db()?, id)? {
        return Ok(set);
    }
    let mut rows = vec![];
    for (i, row) in original.rows.iter().enumerate().rev() {
        let Some(done) = &row.receipt else { continue };
        if row.kind != Kind::Move || row.undone {
            continue;
        }
        let mut source = row.source.clone().context("Missing original identity")?;
        let original_parent = source.parent.clone();
        source.stamp = done.stamp.clone();
        source.parent = done.folder.clone();
        rows.push(Row {
            kind: Kind::Move,
            path: row.dest().to_owned(),
            to: Some(row.path.clone()),
            revision: Some(done.revision.clone()),
            selected: true,
            conflict: None,
            warnings: vec![],
            source: Some(source),
            parent: Some(original_parent),
            receipt: None,
            reverse_index: Some(i),
            undone: false,
        });
    }
    ensure!(!rows.is_empty(), "No completed moves to undo");
    let mut set = ChangeSet {
        id: uid(),
        title: format!("Undo {}", original.title)
            .chars()
            .take(160)
            .collect(),
        created: now(),
        source: "local".into(),
        version: 1,
        status: Status::Pending,
        rows,
        error: None,
        undo_of: Some(original.id.clone()),
        remaining_of: None,
        needs_review: false,
        owner: None,
    };
    validate::review(store, &mut set)?;
    for row in &mut set.rows {
        row.selected = row.conflict.is_none();
    }
    let db = store.db()?;
    if let Some(set) = existing(&db, id)? {
        return Ok(set);
    }
    ensure!(
        load(&db, id)?.version == original.version,
        "Conflict: the original batch changed"
    );
    set.insert(&db)?;
    Ok(set)
}

// Preserve reviewed source identities. A parent created by a completed row
// now has a real on-disk identity which becomes part of the next review.
pub(super) fn remaining(store: &Store, id: &str) -> Result<ChangeSet> {
    let original = load(&*store.db()?, id)?;
    ensure!(
        original.status == Status::Interrupted,
        "Choose an interrupted change set"
    );
    let mut rows = vec![];
    for row in &original.rows {
        if !row.selected || row.receipt.is_some() {
            continue;
        }
        let mut next = row.clone();
        if let Some(folder) = original
            .rows
            .iter()
            .filter(|r| r.kind == Kind::Mkdir && row.dest().starts_with(&r.path))
            .filter_map(|r| r.receipt.as_ref())
            .max_by_key(|r| r.folder.path.components().count())
        {
            next.parent = Some(folder.folder.clone());
        }
        rows.push(next);
    }
    ensure!(!rows.is_empty(), "No remaining changes");
    let mut set = ChangeSet {
        id: uid(),
        title: original.title.clone(),
        created: now(),
        source: original.source.clone(),
        version: 1,
        status: Status::Pending,
        rows,
        error: None,
        undo_of: original.undo_of.clone(),
        remaining_of: Some(id.to_owned()),
        needs_review: false,
        owner: original.owner.clone(),
    };
    validate::review(store, &mut set)?;
    let db = store.db()?;
    let child: Option<String> = db
        .query_row(
            "SELECT id FROM change_sets WHERE json_extract(summary,'$.remainingOf')=?
             AND json_extract(summary,'$.status') != 'rejected'",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(child) = child {
        return load(&db, &child);
    }
    if let Some(parent) = &set.undo_of {
        ensure!(
            existing(&db, parent)?.is_none(),
            "Finish the open undo review first"
        );
        for row in &mut set.rows {
            row.selected = row.conflict.is_none();
        }
    }
    ensure!(
        load(&db, id)?.version == original.version,
        "Conflict: the original batch changed"
    );
    set.insert(&db)?;
    Ok(set)
}
