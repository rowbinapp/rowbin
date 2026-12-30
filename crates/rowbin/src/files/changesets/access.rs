//! Only the broker attaches a grant. A reviewed change set keeps its original
//! grant version, including when a local user edits a proposed destination.
use super::{ChangeSet, Kind, Plan, Row, Status, load, plan, validate};
use crate::{
    formats, links, sharing,
    store::{Store, required},
};
use anyhow::{Result, ensure};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Owner {
    pub(super) root: PathBuf,
    id: String,
    version: String,
}
impl Owner {
    pub(super) fn from_request(store: &Store, p: &Value) -> Result<Self> {
        let owner = Self {
            id: required(p, "share")?.into(),
            version: required(p, "shareVersion")?.into(),
            root: PathBuf::from(required(p, "root")?),
        };
        owner.check(&*store.db()?)?;
        Ok(owner)
    }
    pub(super) fn attach(&self, p: &mut Value) {
        p["root"] = json!(self.root);
        p["origin"] = json!(self.root);
        p["share"] = json!(self.id);
        p["shareVersion"] = json!(self.version);
    }
    pub(super) fn check(&self, db: &Connection) -> Result<()> {
        let mut p = json!({});
        self.attach(&mut p);
        sharing::check_request(db, &p)?;
        let same: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM shares WHERE id=? AND json_extract(body,'$.root')=?)",
            rusqlite::params![self.id, self.root.to_str()],
            |r| r.get(0),
        )?;
        ensure!(same, "Shared folder changed");
        Ok(())
    }
}
impl ChangeSet {
    pub(super) fn grant(&self, store: &Store) -> Result<Option<Value>> {
        let Some(owner) = &self.owner else {
            return Ok(None);
        };
        let g = sharing::grant(store, &owner.id)?;
        ensure!(
            g["version"] == owner.version
                && g["root"] == json!(owner.root)
                && sharing::allowed(&g, "propose_changeset"),
            "Permission changed. Request a new change set."
        );
        Ok(Some(g))
    }
    pub(super) fn resolve(&self, p: &Value, name: &str) -> Result<PathBuf> {
        if let Some(owner) = &self.owner {
            sharing::files::planned(&owner.root, name)
        } else {
            validate::local_path(p, name)
        }
    }
    pub(super) fn display<'a>(&self, path: &'a Path) -> &'a Path {
        if let Some(g) = &self.owner {
            path.strip_prefix(&g.root).unwrap_or_else(|_| Path::new(""))
        } else {
            path
        }
    }
    pub(super) fn attach(&self, p: &mut Value) {
        if let Some(g) = &self.owner {
            g.attach(p);
        }
    }
}

pub(super) fn authorize(g: &Value, row: &Row) -> Result<()> {
    let root = Path::new(required(g, "root")?);
    for path in std::iter::once(&row.path).chain(row.to.iter()) {
        let name = path.strip_prefix(root)?.to_str().unwrap_or_default();
        ensure!(
            allowed_path(g, row.kind, root, name)? == *path,
            "Path outside this connection"
        );
    }
    Ok(())
}

fn allowed_path(g: &Value, kind: Kind, root: &Path, name: &str) -> Result<PathBuf> {
    let tool = if kind == Kind::Mkdir { "mkdir" } else { "move" };
    ensure!(
        sharing::allowed(g, tool),
        "Operation denied by this connection"
    );
    let path = sharing::files::planned(root, name)?;
    ensure!(
        kind == Kind::Mkdir || g["otherFiles"] == true || formats::kind(&path).is_ok(),
        "File type outside this connection"
    );
    Ok(path)
}

pub(crate) fn check_link(store: &Store, p: &Value, id: &str) -> Result<()> {
    let set = load(&*store.db()?, id)?;
    if p["origin"].is_string() || p["share"].is_string() {
        ensure!(
            set.owner
                .as_ref()
                .is_some_and(|g| p["origin"] == json!(g.root)
                    && p["share"] == g.id
                    && p["shareVersion"] == g.version),
            "Change set unavailable"
        );
        set.grant(store)?;
    }
    Ok(())
}

pub(in crate::files) fn operations_schema() -> Value {
    let path = json!({"type":"string","minLength":1});
    json!({
        "type":"array", "minItems":1, "maxItems":200,
        "items":{"oneOf":[
            {
                "type":"object",
                "properties":{"type":{"const":"move"},"path":path,"to":path,"revision":path},
                "required":["type","path","to","revision"],
                "additionalProperties":false
            },
            {
                "type":"object",
                "properties":{"type":{"const":"mkdir"},"path":path},
                "required":["type","path"],
                "additionalProperties":false
            }
        ]}
    })
}

// Before a separate "Ask" on reading/proposing, reject invalid operations
// without decoding file contents or publishing any proposal.
pub(in crate::files) fn preflight(store: &Store, p: &Value) -> Result<()> {
    let owner = Owner::from_request(store, p)?;
    if p["op"] == "getChangeset" {
        return check_link(store, p, required(&p["plan"], "id")?);
    }
    let g = sharing::grant(store, &owner.id)?;
    for op in Plan::parse(p)?.operations {
        for name in std::iter::once(op.path).chain(op.to) {
            let path = allowed_path(&g, op.kind, &owner.root, &name)?;
            validate::path(store, &path)?;
        }
    }
    Ok(())
}

pub(in crate::files) fn shared(store: &Store, p: &Value) -> Result<Value> {
    let owner = Owner::from_request(store, p)?;
    let mut set = if p["op"] == "proposeChangeset" {
        let set = plan(store, p, None)?;
        let db = store.db()?;
        owner.check(&db)?;
        set.insert(&db)?;
        set
    } else {
        let s = load(&*store.db()?, required(&p["plan"], "id")?)?;
        ensure!(s.owner.as_ref() == Some(&owner), "Change set unavailable");
        s
    };
    set.grant(store)?;
    if set.status == Status::Pending && p["op"] == "getChangeset" {
        super::validate::review(store, &mut set)?;
    }
    let mut result = set.details();
    // Never return local grant roots, private warnings or filesystem errors.
    result.as_object_mut().unwrap().remove("root");
    if result["error"].is_string() {
        result["error"] = json!("Execution stopped. Review in Rowbin.");
    }
    for row in result["operations"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("warnings");
        if row["conflict"].is_string() {
            row["conflict"] = json!("Conflict. Review in Rowbin.");
        }
    }
    let mut target = links::owner(p);
    target["kind"] = json!("changeset");
    target["id"] = json!(set.id);
    result["appLink"] = links::make(store, &target)?["appLink"].take();
    owner.check(&*store.db()?)?;
    Ok(result)
}
