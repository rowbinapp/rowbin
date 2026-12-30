//! Built-in file operations. Clients select an operation. The broker owns
//! permissions, revision checks and publication regardless of the caller.
pub(crate) mod changesets;
mod local;
mod recovery;

pub(crate) use local::{private, visible};

use crate::{
    formats, mcp, sharing,
    store::{Store, required},
};
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Operation {
    List,
    Status,
    Create,
    Mkdir,
    Move,
    Duplicate,
    Trash,
    ProposeChangeSet,
    GetChangeSet,
}

pub(crate) struct Spec {
    pub action: Operation,
    pub wire: &'static str,
    tool: &'static str,
    target: Target,
    help: &'static str,
    required: &'static [&'static str],
    optional: &'static [&'static str],
    pub permissions: &'static [&'static str],
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
enum Target {
    Folder,
    Editable,
    Regular,
    ChangeSet,
}

impl Spec {
    pub(crate) fn validate_arguments(&self, args: &Value) -> Result<()> {
        for key in self.required {
            if *key == "operations" {
                ensure!(args[*key].is_array(), "Supply operations");
            } else {
                required(args, key)?;
            }
        }
        for key in self.optional {
            ensure!(
                args.get(*key).is_none_or(Value::is_string),
                "Expected text for {key}"
            );
        }
        Ok(())
    }
}
use Operation::*;
const OPS: &[Spec] = &[
    Spec {
        action: List,
        target: Target::Folder,
        wire: "list",
        tool: "rowbin_list",
        help: "List files and folders in a shared folder. Files with supported=false can only be organized.",
        required: &[],
        optional: &["path"],
        permissions: &["read"],
    },
    Spec {
        action: Status,
        target: Target::Regular,
        wire: "stat",
        tool: "rowbin_status",
        help: "Get the current revision, size and working copy status without returning file contents.",
        required: &["path"],
        optional: &[],
        permissions: &["read"],
    },
    Spec {
        action: Create,
        target: Target::Editable,
        wire: "create",
        tool: "rowbin_create",
        help: "Create a blank document, or supply text for CSV, TSV, Markdown or plain text.",
        required: &["path"],
        optional: &["text"],
        permissions: &["create"],
    },
    Spec {
        action: Mkdir,
        target: Target::Folder,
        wire: "mkdir",
        tool: "rowbin_mkdir",
        help: "Create one folder under an existing directory.",
        required: &["path"],
        optional: &[],
        permissions: &["create"],
    },
    Spec {
        action: Move,
        target: Target::Regular,
        wire: "move",
        tool: "rowbin_move",
        help: "Move or rename a file with its history. Keep the format and choose an unused destination.",
        required: &["path", "revision", "to"],
        optional: &[],
        permissions: &["read", "move"],
    },
    Spec {
        action: Duplicate,
        target: Target::Regular,
        wire: "duplicate",
        tool: "rowbin_duplicate",
        help: "Copy the current working file to an unused path with the same format.",
        required: &["path", "revision", "to"],
        optional: &[],
        permissions: &["read", "create", "export"],
    },
    Spec {
        action: Trash,
        target: Target::Regular,
        wire: "trash",
        tool: "rowbin_trash",
        help: "Send a file without unsaved work to the system Trash.",
        required: &["path", "revision"],
        optional: &[],
        permissions: &["read", "trash"],
    },
    Spec {
        action: ProposeChangeSet,
        target: Target::ChangeSet,
        wire: "proposeChangeset",
        tool: "rowbin_propose_changeset",
        help: "Propose up to 100 file moves or renames and 100 folder creations. Supply relative paths, the revision from rowbin_status for each file and a title. Return appLink for local review. No files change until a person approves in Rowbin.",
        required: &["title", "operations"],
        optional: &[],
        permissions: &["read", "propose"],
    },
    Spec {
        action: GetChangeSet,
        target: Target::ChangeSet,
        wire: "getChangeset",
        tool: "rowbin_get_changeset",
        help: "Inspect this connection's change set, its conflicts and outcomes by ID. Cannot approve or undo.",
        required: &["id"],
        optional: &[],
        permissions: &["read", "propose"],
    },
];

impl Operation {
    pub fn wire(self) -> &'static str {
        OPS.iter()
            .find(|spec| spec.action == self)
            .expect("registered operation")
            .wire
    }
    fn read_only(self) -> bool {
        matches!(self, List | Status)
    }
}

pub(crate) fn by_tool(name: &str) -> Option<&'static Spec> {
    OPS.iter()
        .find(|s| s.tool.strip_prefix("rowbin_") == Some(name))
}
pub(crate) fn tools(read_only: bool) -> impl Iterator<Item = rmcp::model::Tool> {
    OPS.iter()
        .filter(move |s| s.action.read_only() == read_only)
        .map(|spec| {
            let mut fields = json!({});
            for key in spec.required.iter().chain(spec.optional) {
                fields[*key] = json!({"type":"string"});
            }
            if spec.action == ProposeChangeSet {
                fields["operations"] = changesets::operations_schema();
            }
            mcp::tool(spec.tool, spec.help, fields, spec.required)
        })
}

pub(crate) fn by_wire(wire: &str) -> Option<&'static Spec> {
    OPS.iter().find(|s| s.wire == wire)
}

/// Only a stored, versioned connection can widen a remote folder listing.
/// The fixed-root stdio server has no grant and only gets document reads.
struct Scope<'a> {
    root: Option<&'a Path>,
    request: &'a Value,
    other_files: bool,
}
impl<'a> Scope<'a> {
    fn new(store: &Store, p: &'a Value, spec: &Spec) -> Result<Self> {
        let root = p["root"].as_str().map(Path::new);
        let grant = p["share"]
            .as_str()
            .map(|id| sharing::grant(store, id))
            .transpose()?;
        if let Some(g) = &grant {
            ensure!(
                p["shareVersion"] == g["version"] && root == Some(Path::new(required(g, "root")?)),
                "Permission changed"
            );
            ensure!(
                sharing::allowed(g, spec.tool.trim_start_matches("rowbin_")),
                "Operation denied"
            );
        } else if root.is_some() {
            ensure!(
                spec.action.read_only(),
                "Connect a revocable folder to manage files"
            );
        }
        let other_files = root.is_none() || grant.as_ref().is_some_and(|g| g["otherFiles"] == true);
        Ok(Self {
            root,
            request: p,
            other_files,
        })
    }
    fn check(&self, db: &Connection) -> Result<()> {
        let p = self.request;
        if p["share"].is_string() {
            sharing::check_request(db, p)?;
        }
        if let Some(id) = p["fileId"].as_str() {
            crate::links::check_document(db, Path::new(required(p, "path")?), id)?;
        }
        Ok(())
    }
    fn path(&self, store: &Store, path: &Path, folder: bool) -> Result<()> {
        ensure!(!path.is_symlink(), "Cannot follow symlinks");
        ensure!(
            !local::private(store, path),
            "Rowbin profile files are private"
        );
        if let Some(root) = self.root {
            let relative = path
                .strip_prefix(root)
                .context("Outside the authorized workspace")?;
            ensure!(
                folder || path != root,
                "Choose a file inside the authorized workspace"
            );
            for part in relative.iter() {
                ensure!(local::visible(part), "Hidden files cannot be shared");
                #[cfg(windows)]
                ensure!(
                    !part.to_string_lossy().contains(':'),
                    "Use a regular filename"
                );
            }
            ensure!(
                crate::store::canonical(path)? == path,
                "File location changed"
            );
        }
        ensure!(
            folder || self.other_files || formats::kind(path).is_ok(),
            "File type is outside this connection"
        );
        Ok(())
    }
}
fn validate<'a>(store: &Store, spec: &Spec, p: &'a Value) -> Result<Scope<'a>> {
    let scope = Scope::new(store, p, spec)?;
    let path = Path::new(required(p, "path")?);
    scope.path(store, path, spec.target == Target::Folder)?;
    if spec.target == Target::Editable {
        let format = formats::kind(path)?;
        ensure!(
            matches!(format, "txt" | "md" | "csv" | "docx" | "xlsx"),
            "Only editable documents can be created"
        );
        if p["text"].is_string() {
            ensure!(
                matches!(format, "txt" | "md" | "csv"),
                "Only text formats accept text"
            );
        }
    }
    if matches!(spec.action, Move | Duplicate) {
        let to = Path::new(required(p, "to")?);
        scope.path(store, to, false)?;
        let same = match formats::kind(path) {
            Ok(kind) => formats::kind(to).is_ok_and(|k| k == kind),
            Err(_) => path
                .extension()
                .unwrap_or_default()
                .eq_ignore_ascii_case(to.extension().unwrap_or_default()),
        };
        ensure!(same, "Choose a destination with the same format");
    }
    Ok(scope)
}
/// Before creating a review, reject unsupported operations and out-of-scope
/// names. Never treat this as permission to skip the execution-time checks.
pub(crate) fn preflight(store: &Store, tool: &str, p: &mut Value) -> Result<()> {
    if let Some(spec) = by_tool(tool) {
        if spec.target == Target::ChangeSet {
            return changesets::preflight(store, p);
        }
        let scope = validate(store, spec, p)?;
        if let Some((id, stamp)) = local::preflight(store, &scope, spec.action, p)? {
            p["pendingFile"] = json!(id);
            p["pendingStamp"] = json!(stamp.revision());
        }
    }
    Ok(())
}
pub(crate) fn execute(store: &Store, spec: &Spec, p: &Value) -> Result<Value> {
    if spec.target == Target::ChangeSet {
        return changesets::shared(store, p);
    }
    let scope = validate(store, spec, p)?;
    local::execute(store, &scope, spec.action, p, None)
}
pub(crate) use recovery::{migrate, recover};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_is_unambiguous_and_fixed_roots_have_no_management_writes() {
        for op in OPS {
            assert_eq!(op.action.wire(), op.wire);
            assert_eq!(by_wire(op.wire).unwrap().action, op.action);
            assert_eq!(
                by_tool(op.tool.strip_prefix("rowbin_").unwrap())
                    .unwrap()
                    .action,
                op.action
            );
            assert!(!op.permissions.is_empty());
        }
        assert_eq!(
            tools(true).map(|t| t.name.to_string()).collect::<Vec<_>>(),
            ["rowbin_list", "rowbin_status"]
        );
    }
}
