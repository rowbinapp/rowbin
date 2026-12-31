//! A second adapter for contract tests only. Two clients have independent
//! sessions and no filesystem. An organization owns its bytes, feed and index.
use super::*;
use crate::store::{Store, hash};
use anyhow::Context;
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Space {
    members: BTreeMap<String, String>,
    objects: BTreeMap<String, Vec<u8>>,
    events: Vec<Event>,
}
impl Space {
    fn check(&self, s: &Session) -> Result<()> {
        ensure!(
            s.version.is_some() && self.members.get(&s.actor) == s.version.as_ref(),
            "Access revoked"
        );
        Ok(())
    }
    fn publish(&mut self, key: &FileKey, bytes: &[u8]) -> Value {
        let action = if self
            .objects
            .insert(key.id.clone(), bytes.to_vec())
            .is_none()
        {
            "add"
        } else {
            "version"
        };
        let revision = hash(bytes);
        self.events.push(Event {
            seq: self.events.len() as i64 + 1,
            file_id: key.id.clone(),
            revision: revision.clone(),
            action: action.into(),
        });
        json!({"fileId":key.id,"revision":revision})
    }
}

#[derive(Clone, Default)]
struct Shared(Arc<Mutex<BTreeMap<String, Space>>>);
impl Shared {
    fn join(&self, workspace: &str, actor: &str) -> Session {
        let version = crate::store::uid();
        self.0
            .lock()
            .unwrap()
            .entry(workspace.into())
            .or_default()
            .members
            .insert(actor.into(), version.clone());
        Session {
            workspace: workspace.to_owned(),
            actor: actor.to_owned(),
            version: Some(version),
        }
    }
    fn access<T>(&self, s: &Session, call: impl FnOnce(&mut Space) -> Result<T>) -> Result<T> {
        let mut db = self.0.lock().unwrap();
        let space = db.get_mut(&s.workspace).context("Unknown workspace")?;
        space.check(s)?;
        call(space)
    }
    fn add(&self, s: &Session, id: &str, bytes: &[u8]) -> Result<FileKey> {
        let file = FileKey {
            workspace: s.workspace.clone(),
            id: id.into(),
        };
        self.access(s, |space| {
            ensure!(!space.objects.contains_key(id), "Conflict");
            space.publish(&file, bytes);
            Ok(file)
        })
    }
}
impl Authorization for Shared {
    fn authorize(&self, s: &Session) -> Result<()> {
        self.access(s, |_| Ok(()))
    }
}
impl Storage for Shared {
    fn read(&self, s: &Session, file: &FileKey) -> Result<Document> {
        ensure!(file.workspace == s.workspace, "Outside workspace");
        self.access(s, |space| {
            let bytes = space.objects.get(&file.id).context("Missing file")?.clone();
            Ok(Document {
                file: file.clone(),
                kind: "txt".into(),
                revision: hash(&bytes),
                bytes,
            })
        })
    }
    fn commit(&self, s: &Session, base: &Document, bytes: &[u8]) -> Result<Value> {
        ensure!(s.workspace == base.file.workspace, "Outside workspace");
        self.access(s, |space| {
            ensure!(
                hash(space.objects.get(&base.file.id).context("Missing file")?) == base.revision,
                "Conflict"
            );
            Ok(space.publish(&base.file, bytes))
        })
    }
}
impl Changes for Shared {
    fn since(&self, s: &Session, after: Option<i64>) -> Result<(i64, Vec<Event>)> {
        self.access(s, |space| {
            let latest = space.events.len() as i64;
            Ok((
                latest,
                space
                    .events
                    .iter()
                    .filter(|e| e.seq > after.unwrap_or(latest))
                    .cloned()
                    .collect(),
            ))
        })
    }
}
impl Index for Shared {
    fn search(&self, s: &Session, query: &Value) -> Result<Value> {
        let q = crate::store::required(query, "query")?;
        self.access(s, |space| {
            Ok(json!(
                space
                    .objects
                    .iter()
                    .filter(|(_, b)| String::from_utf8_lossy(b).contains(q))
                    .map(|(id, _)| id)
                    .collect::<Vec<_>>()
            ))
        })
    }
}
impl ModelService for Shared {
    async fn generate(&self, s: &Session, prompt: &str, _stream: bool) -> Result<String> {
        let result = self.search(s, &json!({"query":prompt}))?.to_string();
        if prompt == "revoke during generation" {
            self.access(s, |space| {
                space.members.remove(&s.actor);
                Ok(())
            })?;
        }
        Ok(result)
    }
}

#[tokio::test]
async fn two_clients_share_versions_and_model_but_never_cross_organizations() -> Result<()> {
    let a = Shared::default();
    let b = a.clone();
    let alice = a.join("work", "alice");
    let bob = b.join("work", "bob");
    let private = b.join("personal", "bob");
    let other = b.add(&private, "report", b"private")?;
    let (cursor, _) = b.since(&bob, None)?;
    let file = a.add(&alice, "report", b"original")?;
    let (cursor, discovered) = b.since(&bob, Some(cursor))?;
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].file_id, file.id);
    let stale = b.read(&bob, &file)?;
    let append: Vec<Change> =
        serde_json::from_value(json!([{"type":"appendText","value":" updated"}]))?;
    edit(&a, &alice, &file, &stale.revision, Some(&append))?;
    let (_, updates) = b.since(&bob, Some(cursor))?;
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].revision, hash(b"original updated"));
    assert!(edit(&b, &bob, &file, &stale.revision, Some(&append)).is_err());
    assert!(b.commit(&bob, &stale, b"racing overwrite").is_err());
    assert_eq!(b.read(&bob, &file)?.bytes, b"original updated");
    assert_eq!(infer(&b, &bob, "updated", false).await?, "[\"report\"]");
    assert_eq!(infer(&a, &alice, "private", false).await?, "[]");
    assert!(a.read(&alice, &other).is_err());
    assert!(edit(&b, &private, &file, &updates[0].revision, None).is_err());
    assert_eq!(b.read(&private, &other)?.bytes, b"private");
    let pending = b.read(&bob, &file)?;
    assert!(
        infer(&b, &bob, "revoke during generation", false)
            .await
            .is_err()
    );
    assert!(b.commit(&bob, &pending, b"too late").is_err());
    assert!(b.since(&bob, Some(0)).is_err());
    assert!(b.search(&bob, &json!({"query":"original"})).is_err());
    let rejoined = b.join("work", "bob");
    assert!(b.read(&bob, &file).is_err());
    assert_eq!(b.read(&rejoined, &file)?.bytes, b"original updated");
    Ok(())
}

#[test]
fn local_identity_and_change_cursor_survive_restart_and_do_not_leak_paths() -> Result<()> {
    let home = tempfile::tempdir()?;
    let dir = home.path().canonicalize()?;
    let store = Store::start(&dir)?;
    let s = store.session(&Value::Null)?;
    let path = dir.join("report.txt");
    store.files("create", &json!({"path":path}))?;
    let (cursor, events) = store.since(&s, Some(0))?;
    let file_id = events[0].file_id.clone();
    let draft = store.files(
        "edit",
        &json!({"path":path,"revision":hash(b""),"changes":[{"type":"appendText","value":"new"}]}),
    )?;
    assert!(store.since(&s, Some(cursor))?.1.is_empty());
    store.files("save", &json!({"path":path,"revision":draft["revision"]}))?;
    store.files(
        "move",
        &json!({"path":path,"to":dir.join("moved.txt"),"revision":draft["revision"]}),
    )?;
    drop(store);
    let store = Store::start(&dir)?;
    let (_, updates) = store.since(&s, Some(cursor))?;
    assert_eq!(
        updates
            .iter()
            .map(|e| e.action.as_str())
            .collect::<Vec<_>>(),
        ["save", "move"]
    );
    assert!(updates.iter().all(|e| e.file_id == file_id));
    assert!(!json!(updates).to_string().contains("txt"));
    let grant = store.session(&json!({"share":"client","shareVersion":"v1"}))?;
    assert!(store.since(&grant, Some(0)).is_err());
    let separate = tempfile::tempdir()?;
    assert!(Store::start(separate.path())?.since(&s, Some(0)).is_err());
    Ok(())
}
