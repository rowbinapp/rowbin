use super::*;
use crate::store;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::path::{Component, PathBuf};

// Change sets can include parents which do not exist yet. Keep the same
// component and symlink checks, then verify parent identity on publication.
pub(crate) fn planned(root: &Path, name: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    ensure!(!name.is_empty(), "Use a relative path");
    for part in Path::new(name).components() {
        let Component::Normal(part) = part else {
            bail!("Use a relative path inside the share")
        };
        ensure!(crate::files::visible(part), "Hidden files cannot be shared");
        #[cfg(windows)]
        ensure!(
            !part.to_string_lossy().contains(':'),
            "Use a regular filename"
        );
        path.push(part);
        ensure!(!path.is_symlink(), "Cannot follow symlinks");
    }
    ensure!(path != root, "Choose an item inside the shared folder");
    Ok(path)
}
pub(crate) fn scoped(root: &Path, name: &str) -> Result<PathBuf> {
    let path = planned(root, name)?;
    ensure!(store::scoped(root, name)? == path, "File location changed");
    Ok(path)
}
pub(crate) fn owns(db: &rusqlite::Connection, id: &str, p: &Value) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM proposals p LEFT JOIN share_proposals s ON s.id=p.id LEFT JOIN jobs j ON j.id=p.job WHERE p.id=?1 AND p.path=?2 AND p.rev=?3 AND coalesce(s.share,json_extract(j.request,'$.share'))=?4)",
 params![id,required(p,"path")?,required(p,"revision")?,required(p,"share")?],|r|r.get(0))?)
}
pub(super) fn run(db: &Store, op: &str, p: &Value) -> Result<Value> {
    match op {
        "proposals" => {
            let mut a = db.files("proposals", p)?;
            let conn = db.db()?;
            check_request(&conn, p)?;
            a.as_array_mut().unwrap().retain(|v| {
                owns(
                    &conn,
                    v["id"].as_str().unwrap_or(""),
                    &json!({"share":p["share"],"path":v["path"],"revision":v["revision"]}),
                )
                .unwrap_or(false)
            });
            Ok(a)
        }
        "propose" | "apply" | "reject" => db.files(op, p),
        "create" => {
            let mut next = p.clone();
            if let Some(text) = p["text"].as_str() {
                next["data"] = json!(STANDARD.encode(text));
            }
            let mut out = db.files("create", &next)?;
            out.as_object_mut().unwrap().remove("data");
            Ok(out)
        }
        "version_pin" => db.files("versionPin", p),
        "edit" | "save" => db.shared_file(op, p),
        op if crate::files::by_wire(op).is_some() => db.files(op, p),
        "open" | "inspect" | "versionDiff" | "versions" => db.files(op, p),
        _ => bail!("Unsupported shared file operation"),
    }
}
