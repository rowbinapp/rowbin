//! A local link records a user's choice of file. It never becomes a project
//! root, an index record, a tool argument or a grant to its parent directory.
use super::*;
use crate::{
    formats, links,
    store::{canonical, open_regular},
    workspace,
};

pub(super) fn references(store: &Store, proj: &Project) -> Result<Value> {
    let db = store.db()?;
    let mut entries = db.prepare(
        "SELECT d.id,d.path FROM project_references r
        JOIN documents d ON d.id=r.document WHERE r.project=? ORDER BY r.created,d.path",
    )?;
    let rows=entries.query_map([&proj.id],|r|{
        let id:String=r.get(0)?;
        let path=PathBuf::from(r.get::<_,String>(1)?);
        let kind=formats::kind(&path).ok();
        let valid=path.is_file() && path.canonicalize().is_ok_and(|p|p==path);
        Ok(json!({"fileId":id,"path":path,"name":path.file_name().and_then(|n|n.to_str()),
            "linked":true,"available":valid,"kind":kind.unwrap_or("other"),"supported":kind.is_some()}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!(rows))
}

pub(super) fn unlink(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let id = required(p, "fileId")?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let count = tx.execute(
        "DELETE FROM project_references WHERE project=? AND document=?",
        params![proj.id, id],
    )?;
    ensure!(count == 1, "Unknown local link");
    workspace::record_event(&tx, id, "", "unlink")?;
    tx.commit()?;
    Ok(json!({"unlinked":id}))
}
pub(super) fn folder(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let path = Path::new(required(p, "path")?);
    ensure!(
        proj.roots.iter().any(|root| root == path) || proj.allows(path),
        "Choose a project folder"
    );
    ensure!(path.canonicalize()? == path, "Project folder changed");
    let mut items = store.files("list", &json!({"path":path}))?;
    items.as_array_mut().unwrap().retain(|entry| {
        entry["path"]
            .as_str()
            .is_some_and(|s| proj.allows(Path::new(s)))
    });
    Ok(items)
}
fn queue(db: &Connection, id: &str) -> Result<()> {
    db.execute("UPDATE projects SET scan=max(scan,1),state=CASE WHEN paused=1 THEN state ELSE 'queued' END WHERE id=?",[id])?;
    Ok(())
}

/// Recheck the destination in the same transaction that publishes the copy.
/// The project may have been reconfigured during a large streaming copy.
pub(crate) fn prepare_copy(db: &Connection, p: &Value, dest: &Path) -> Result<()> {
    let Some(id) = p["copyProject"].as_str() else {
        return Ok(());
    };
    let proj = load(db, id)?;
    ensure!(
        proj.roots
            .iter()
            .any(|r| Some(r.as_path()) == dest.parent())
            && proj.allows(dest),
        "Project destination changed or is excluded"
    );
    if let Some(link) = p["replaceLink"].as_str() {
        let count = db.execute(
            "DELETE FROM project_references WHERE project=? AND document=? AND
            EXISTS (SELECT 1 FROM documents WHERE id=? AND path=?)",
            params![id, link, link, required(p, "path")?],
        )?;
        ensure!(count == 1, "Local link changed. Choose the file again.");
        workspace::record_event(db, link, "", "unlink")?;
    }
    queue(db, id)
}
pub(super) fn add(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let raw = Path::new(required(p, "path")?);
    ensure!(!raw.is_symlink(), "Choose a regular file");
    let path = canonical(raw)?;
    ensure!(
        !crate::files::private(store, &path),
        "Rowbin profile files are private"
    );
    open_regular(&path)?;
    let inside = proj.allows(&path);
    let copy = p["copyTo"].is_string()
        || p["copy"]
            .as_bool()
            .unwrap_or(store.setting("copyOnAdd")? == true);
    if copy && (!inside || p["copyTo"].is_string()) {
        let folder = match p["copyTo"].as_str() {
            Some(s) => Path::new(s),
            None => {
                ensure!(
                    proj.roots.len() == 1,
                    "Choose a project folder for the copy"
                );
                &proj.roots[0]
            }
        };
        ensure!(
            proj.roots.iter().any(|r| r == folder) && folder.canonicalize()? == folder,
            "Choose a current project folder"
        );
        let to = folder.join(path.file_name().context("Choose a file")?);
        ensure!(
            proj.allows(&to),
            "That filename is excluded from the project"
        );
        let revision = match p["revision"].as_str() {
            Some(rev) => json!(rev),
            None => store.files("stat", &json!({"path":path,"metadataFallback":true}))?["revision"]
                .clone(),
        };
        let mut result = store.files(
            "duplicate",
            &json!({"path":path,"to":to,"revision":revision,
            "copyProject":proj.id,"replaceLink":p["replaceLink"]}),
        )?;
        result["linked"] = json!(false);
        result["copied"] = json!(true);
        return Ok(result);
    }
    let mut conn = store.db()?;
    let db = conn.transaction()?;
    let id = links::document_id(&db, &path)?;
    let current = load(&db, &proj.id)?;
    ensure!(
        current.version == proj.version && current.allows(&path) == inside,
        "Project changed. Choose the file again."
    );
    if inside {
        queue(&db, &proj.id)?;
        workspace::record_event(&db, &id, "", "add")?;
    } else {
        let added = db.execute(
            "INSERT OR IGNORE INTO project_references(project,document,created) VALUES(?,?,?)",
            params![proj.id, id, now()],
        )?;
        if added == 1 {
            workspace::record_event(&db, &id, "", "link")?;
        }
    }
    db.commit()?;
    Ok(
        json!({"fileId":id,"linked":!inside,"copied":false,"path":path,"supported":formats::kind(&path).is_ok()}),
    )
}
