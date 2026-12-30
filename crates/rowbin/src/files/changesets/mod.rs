//! A change set is a durable proposal. It never grants authority over a file.
//! Only a local reviewer can revise or publish a proposal.
mod access;
mod follow;
mod publish;
mod validate;

use crate::{
    links,
    store::{Store, now, required, uid},
};
use access::Owner;
pub(crate) use access::check_link;
pub(super) use access::{operations_schema, preflight, shared};
use anyhow::{Context, Result, bail, ensure};
pub(super) use publish::Step;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Move,
    Mkdir,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    title: Option<String>,
    operations: Vec<Input>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    #[serde(rename = "type")]
    kind: Kind,
    path: String,
    to: Option<String>,
    revision: Option<String>,
    selected: Option<bool>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Folder {
    path: PathBuf,
    key: [u64; 2],
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Source {
    file_id: String,
    stamp: String,
    parent: Folder,
    dirty: bool,
    local_version: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Receipt {
    revision: String,
    stamp: String,
    folder: Folder,
}
#[derive(Clone, Serialize, Deserialize)]
struct Row {
    kind: Kind,
    path: PathBuf,
    to: Option<PathBuf>,
    revision: Option<String>,
    selected: bool,
    conflict: Option<String>,
    warnings: Vec<String>,
    source: Option<Source>,
    parent: Option<Folder>,
    receipt: Option<Receipt>,
    reverse_index: Option<usize>,
    undone: bool,
}

impl Row {
    fn dest(&self) -> &Path {
        self.to.as_deref().unwrap_or(&self.path)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Pending,
    Applying,
    Completed,
    Interrupted,
    Rejected,
    Revoked,
    Undone,
}

#[derive(Serialize, Deserialize)]
struct ChangeSet {
    id: String,
    title: String,
    created: i64,
    source: String,
    owner: Option<Owner>,
    version: i64,
    status: Status,
    rows: Vec<Row>,
    error: Option<String>,
    undo_of: Option<String>,
    remaining_of: Option<String>,
    // View-only state derived from the latest filesystem and scope checks.
    #[serde(skip)]
    needs_review: bool,
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS change_sets(
        id TEXT PRIMARY KEY, version INTEGER NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL, summary TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS changes_by_date ON change_sets(created);
    CREATE INDEX IF NOT EXISTS changes_by_status ON change_sets(json_extract(summary,'$.status'));")?;
    Ok(())
}

// Run after move recovery in the same startup transaction. If the last
// selected step was published, only the terminal status was missing.
pub(crate) fn recover(db: &Connection) -> Result<()> {
    let ids = db
        .prepare("SELECT id FROM change_sets WHERE json_extract(summary,'$.status')='applying'")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let mut set = load(db, &id)?;
        if set.rows.iter().any(|r| r.selected && r.receipt.is_none()) {
            set.error = Some("Review remaining changes after restart.".into());
            set.transition(db, Status::Interrupted)?;
        } else {
            set.transition(db, Status::Completed)?;
        }
    }
    Ok(())
}

pub(crate) fn revoke(db: &Connection, id: &str) -> Result<()> {
    let ids = db
        .prepare(
            "SELECT id FROM change_sets
            WHERE json_extract(summary,'$.status')='pending' AND json_extract(body,'$.owner.id')=?",
        )?
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let mut set = load(db, &id)?;
        set.error =
            Some("Agent access changed. Prepare a new task with a current connection.".into());
        set.transition(db, Status::Revoked)?;
    }
    Ok(())
}

fn load(db: &Connection, id: &str) -> Result<ChangeSet> {
    let s: String = db
        .query_row("SELECT body FROM change_sets WHERE id=?", [id], |r| {
            r.get(0)
        })
        .context("Change set unavailable")?;
    Ok(serde_json::from_str(&s)?)
}
impl ChangeSet {
    fn insert(&self, db: &Connection) -> Result<()> {
        if let Some(owner) = &self.owner {
            owner.check(db)?;
        }
        db.execute(
            "INSERT INTO change_sets(id,version,created,body,summary) VALUES(?,?,?,?,?)",
            params![
                self.id,
                self.version,
                self.created,
                serde_json::to_string(self)?,
                self.summary().to_string()
            ],
        )?;
        Ok(())
    }
    // Version identifies the review a person approved. Recording progress
    // must not change that number. The status predicate claims it once.
    fn persist(&self, db: &Connection, version: i64, status: Status) -> Result<()> {
        ensure!(
            db.execute(
                "UPDATE change_sets SET version=?,body=?,summary=?
                 WHERE id=? AND version=? AND json_extract(summary,'$.status')=?",
                params![
                    self.version,
                    serde_json::to_string(self)?,
                    self.summary().to_string(),
                    self.id,
                    version,
                    json!(status).as_str()
                ]
            )? == 1,
            "Conflict: change set updated. Reload the review."
        );
        Ok(())
    }
    fn revise(&mut self, db: &Connection) -> Result<()> {
        if let Some(owner) = &self.owner {
            owner.check(db)?;
        }
        self.version += 1;
        self.persist(db, self.version - 1, Status::Pending)
    }
    fn transition(&mut self, db: &Connection, status: Status) -> Result<()> {
        use Status::*;
        ensure!(
            matches!(
                (self.status, status),
                (Pending, Applying | Rejected | Revoked)
                    | (Applying, Completed | Interrupted)
                    | (Completed, Undone)
            ),
            "Invalid change set transition"
        );
        let prior = std::mem::replace(&mut self.status, status);
        self.persist(db, self.version, prior)
    }
    fn recheck(&mut self, store: &Store) -> Result<()> {
        // Local reviewers can still inspect or reject an unavailable
        // connection. Do not touch any of its paths in this state.
        if self.owner.is_some() && self.grant(store).is_err() {
            for row in &mut self.rows {
                row.conflict =
                    Some("Shared folder or connection changed. Reconnect in Rowbin.".into());
            }
            return Ok(());
        }
        let before: Vec<_> = self
            .rows
            .iter()
            .map(|r| (r.conflict.is_some(), r.warnings.clone()))
            .collect();
        validate::review(store, self)?;
        self.needs_review = self
            .rows
            .iter()
            .zip(before)
            .any(|(r, (blocked, warnings))| {
                r.selected && (blocked && r.conflict.is_none() || r.warnings != warnings)
            });
        Ok(())
    }
    fn check(&self, p: &Value) -> Result<()> {
        ensure!(
            self.status == Status::Pending && p["version"] == self.version,
            "Conflict: reload the pending change set before deciding"
        );
        Ok(())
    }
    fn summary(&self) -> Value {
        let selected = self.rows.iter().filter(|r| r.selected).count();
        let conflicts = self.rows.iter().filter(|r| r.conflict.is_some()).count();
        let completed = self.rows.iter().filter(|r| r.receipt.is_some()).count();
        let skipped = self.rows.len() - selected;
        let undone = self.rows.iter().filter(|r| r.undone).count();
        let reversible = self
            .rows
            .iter()
            .filter(|r| r.kind == Kind::Move && r.receipt.is_some() && !r.undone)
            .count();
        json!({
            "remainingOf": self.remaining_of,
            "undoOf": self.undo_of,
            "error": self.error,
            "id": self.id,
            "status": self.status,
            "title": self.title,
            "source": self.source,
            "version": self.version,
            "created": self.created,
            "counts": {
                "total": self.rows.len(),
                "selected": selected,
                "conflicts": conflicts,
                "completed": completed,
                "skipped": skipped,
                "undone": undone,
                "reversible": if self.undo_of.is_none() {reversible} else {0},
            },
        })
    }

    fn details(&self) -> Value {
        let mut out = self.summary();
        out["needsReview"] = json!(self.needs_review);
        if let Some(owner) = &self.owner {
            out["root"] = json!(owner.root);
        }
        let rows = self.rows.iter().map(|r| {
            json!({
                "type": r.kind,
                "path": self.display(&r.path),
                "to": r.to.as_deref().map(|p| self.display(p)),
                "selected": r.selected,
                "revision": r.revision,
                "conflict": r.conflict,
                "warnings": r.warnings,
                "completed": r.receipt.is_some(),
                "undone": r.undone,
            })
        });
        out["operations"] = Value::Array(rows.collect());
        out
    }

    fn output(&self, store: &Store) -> Result<Value> {
        let mut out = self.details();
        out["appLink"] =
            links::make(store, &json!({"kind":"changeset","id":self.id}))?["appLink"].take();
        Ok(out)
    }
}
fn list(store: &Store, p: &Value) -> Result<Value> {
    let db = store.db()?;
    let limit = p["historyLimit"]
        .as_u64()
        .and_then(|n| i64::try_from(n).ok())
        .unwrap_or(i64::MAX / 2);
    let items = crate::store::json_rows(
        &db,
        "SELECT summary FROM change_sets
        ORDER BY json_extract(summary,'$.status') IN ('pending','applying') DESC, created DESC,rowid DESC
        LIMIT ?+(SELECT count(*) FROM change_sets WHERE json_extract(summary,'$.status') IN ('pending','applying'))",
        [limit],
    )?;
    Ok(Value::Array(items))
}
impl Plan {
    fn parse(p: &Value) -> Result<Self> {
        let input: Self = serde_json::from_value(p["plan"].clone())?;
        if let Some(title) = &input.title {
            ensure!(
                !title.trim().is_empty()
                    && title.chars().count() <= 160
                    && !title.chars().any(char::is_control),
                "Choose a title of 1 to 160 characters"
            );
        }
        let files = input
            .operations
            .iter()
            .filter(|i| i.kind == Kind::Move)
            .count();
        ensure!(
            !input.operations.is_empty() && files <= 100 && input.operations.len() - files <= 100,
            "Choose up to 100 files and 100 folders"
        );
        for (i, op) in input.operations.iter().enumerate() {
            ensure!(
                op.to.is_some() == (op.kind == Kind::Move),
                "Supply a destination only for a move"
            );
            ensure!(
                op.kind == Kind::Move || op.revision.is_none(),
                "Folders do not take a revision"
            );
            if p["share"].is_string() {
                let raw = &p["plan"]["operations"][i];
                ensure!(
                    raw.get("selected").is_none(),
                    "Only a reviewer selects operations"
                );
                match op.kind {
                    Kind::Mkdir => ensure!(
                        raw.get("to").is_none() && raw.get("revision").is_none(),
                        "Supply only a folder path"
                    ),
                    Kind::Move => ensure!(
                        op.revision.as_ref().is_some_and(|s| !s.trim().is_empty()),
                        "Use the file revision from rowbin_status"
                    ),
                }
            }
        }
        Ok(input)
    }
}

fn plan(store: &Store, p: &Value, existing: Option<ChangeSet>) -> Result<ChangeSet> {
    let input = Plan::parse(p)?;
    let new = existing.is_none();
    let mut set = existing.unwrap_or_else(|| ChangeSet {
        id: uid(),
        title: "Organize files".into(),
        created: now(),
        source: if p["source"] == "cli" {
            "cli"
        } else {
            "desktop"
        }
        .into(),
        version: 1,
        status: Status::Pending,
        rows: vec![],
        error: None,
        undo_of: None,
        remaining_of: None,
        needs_review: false,
        owner: None,
    });
    if new && p["share"].is_string() {
        set.owner = Some(Owner::from_request(store, p)?);
        set.source = required(p, "client")?.to_owned();
    }
    let grant = set.grant(store)?;
    if let Some(title) = input.title {
        set.title = title;
    }
    ensure!(
        new || input.operations.len() == set.rows.len(),
        "Keep all rows in order. Deselect a row to skip it."
    );
    let mut rows = vec![];
    for (i, op) in input.operations.into_iter().enumerate() {
        // A replaced source or ancestor can be unsafe to resolve. A reviewer
        // must still be able to skip that exact row without following it.
        if let Some(old) = set.rows.get(i)
            && old.kind == op.kind
            && set.display(&old.path) == Path::new(&op.path)
            && old.to.as_deref().map(|to| set.display(to)) == op.to.as_deref().map(Path::new)
            && (op.revision.is_none() || op.revision == old.revision)
        {
            let mut row = old.clone();
            row.selected = op.selected.unwrap_or(old.selected);
            rows.push(row);
            continue;
        }
        let path = set.resolve(p, &op.path)?;
        let to = op.to.map(|s| set.resolve(p, &s)).transpose()?;
        let mut row = Row {
            kind: op.kind,
            path,
            to,
            revision: op.revision,
            selected: op.selected.unwrap_or(true),
            conflict: None,
            warnings: vec![],
            source: None,
            parent: None,
            receipt: None,
            reverse_index: None,
            undone: false,
        };
        if let Some(g) = &grant {
            access::authorize(g, &row)?;
        }
        validate::paths(store, &row)?;
        if let Some(old) = set.rows.get(i) {
            ensure!(
                row.kind == old.kind
                    && (row.kind == Kind::Mkdir
                        || row.path == old.path
                            && (row.revision.is_none() || row.revision == old.revision)),
                "A revision may only change destinations and selections"
            );
            ensure!(
                set.undo_of.is_none() || row.dest() == old.dest(),
                "Undo only restores the original path"
            );
            row.reverse_index = old.reverse_index;
            row.selected = op.selected.unwrap_or(old.selected);
            row.source = old.source.clone();
            row.revision = old.revision.clone();
            if row.dest() == old.dest() {
                row.parent = old.parent.clone();
            }
        }
        rows.push(row);
    }
    set.rows = rows;
    if new {
        validate::prepare(store, &mut set)?;
    } else {
        validate::review(store, &mut set)?;
    }
    Ok(set)
}
pub(crate) fn dispatch(store: &Store, p: &Value) -> Result<Value> {
    ensure!(
        p["share"].is_null() && p["origin"].is_null(),
        "Use a trusted local client"
    );
    let action = required(p, "action")?;
    match action {
        "list" => list(store, p),
        "progress" => Ok(load(&*store.db()?, required(p, "id")?)?.summary()),
        "remaining" => follow::remaining(store, required(p, "id")?)?.output(store),
        "undo" => follow::undo(store, required(p, "id")?)?.output(store),
        "plan" | "revise" | "preview" => {
            let existing = if action == "revise" || action == "preview" && p["id"].is_string() {
                let set = load(&*store.db()?, required(p, "id")?)?;
                set.check(p)?;
                Some(set)
            } else {
                None
            };
            let mut set = plan(store, p, existing)?;
            match action {
                "plan" => set.insert(&*store.db()?)?,
                "revise" => set.revise(&*store.db()?)?,
                _ => return Ok(set.details()),
            }
            set.output(store)
        }
        "show" | "reject" | "apply" => {
            let mut set = load(&*store.db()?, required(p, "id")?)?;
            if action != "show" {
                set.check(p)?;
            }
            match action {
                "reject" => {
                    set.transition(&*store.db()?, Status::Rejected)?;
                }
                "apply" => {
                    ensure!(p["confirm"] == true, "Confirm this version before applying");
                    publish::apply(store, &mut set)?;
                }
                _ if set.status == Status::Pending => set.recheck(store)?,
                _ => {}
            }
            set.output(store)
        }
        _ => bail!("Unknown change set action"),
    }
}
