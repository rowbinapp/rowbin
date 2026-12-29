use super::*;
use crate::{formats, store};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    fs,
    path::{Component, PathBuf},
};

pub(crate) fn scoped(root: &Path, name: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    ensure!(!name.is_empty(), "Use a relative path");
    for part in Path::new(name).components() {
        let Component::Normal(part) = part else {
            bail!("Use a relative path inside the share")
        };
        path.push(part);
        ensure!(!path.is_symlink(), "Cannot follow symlinks");
    }
    ensure!(store::scoped(root, name)? == path, "File location changed");
    Ok(path)
}
fn owns(db: &Store, id: &str, p: &Value) -> Result<bool> {
    Ok(db.db()?.query_row("SELECT EXISTS(SELECT 1 FROM proposals p LEFT JOIN share_proposals s ON s.id=p.id LEFT JOIN jobs j ON j.id=p.job WHERE p.id=?1 AND p.path=?2 AND p.rev=?3 AND coalesce(s.share,json_extract(j.request,'$.share'))=?4)",
 params![id,required(p,"path")?,required(p,"revision")?,required(p,"share")?],|r|r.get(0))?)
}
pub(super) fn run(db: &Store, op: &str, p: &Value) -> Result<Value> {
    match op {
        "proposals" => {
            let mut a = db.files("proposals", p)?;
            a.as_array_mut().unwrap().retain(|v| {
                owns(
                    db,
                    v["id"].as_str().unwrap_or(""),
                    &json!({"share":p["share"],"path":v["path"],"revision":v["revision"]}),
                )
                .unwrap_or(false)
            });
            Ok(a)
        }
        "propose" => {
            let value = db.files(op, p)?;
            db.db()?.execute(
                "INSERT INTO share_proposals VALUES(?,?)",
                params![required(&value, "id")?, required(p, "share")?],
            )?;
            Ok(value)
        }
        "apply" | "reject" => {
            ensure!(
                owns(db, required(p, "id")?, p)?,
                "Proposal is outside this connection or stale"
            );
            db.files(op, p)
        }
        "create" => {
            let mut next = p.clone();
            if let Some(text) = p["text"].as_str() {
                ensure!(
                    matches!(
                        formats::kind(Path::new(required(p, "path")?))?,
                        "txt" | "md" | "csv"
                    ),
                    "Only text formats accept text"
                );
                next["data"] = json!(STANDARD.encode(text));
            }
            let mut out = db.files("create", &next)?;
            out.as_object_mut().unwrap().remove("data");
            Ok(out)
        }
        "mkdir" => {
            fs::create_dir(store::request_path(p)?)?;
            Ok(json!({"path":p["path"]}))
        }
        "version_pin" => db.files("versionPin", p),
        "edit" | "save" | "move" | "trash" | "duplicate" => db.shared_file(op, p),
        "list" | "open" | "inspect" | "versionDiff" | "versions" => db.files(op, p),
        _ => bail!("Unsupported shared file operation"),
    }
}
