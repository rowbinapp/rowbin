use anyhow::{Result, ensure};
use clap::Subcommand;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Subcommand)]
pub enum Changes {
    /// Save a proposal for review. Read JSON from a file or - for stdin.
    Plan {
        #[arg(long)]
        file: PathBuf,
    },
    /// List local change sets, newest first.
    List,
    /// Inspect the proposed operations and results.
    Show { id: String },
    /// Save corrected destinations or selections. Accepts edited changes show JSON.
    Revise {
        id: String,
        #[arg(long)]
        version: u64,
        #[arg(long)]
        file: PathBuf,
    },
    /// Publish this exact reviewed version. Requires --confirm.
    Apply {
        id: String,
        #[arg(long)]
        version: u64,
        #[arg(long)]
        confirm: bool,
    },
    /// Prepare a reverse proposal without changing any files.
    Undo { id: String },
    /// Review only the unfinished operations of an interrupted change set.
    Remaining { id: String },
    /// Decline a pending proposal without moving files.
    Reject {
        id: String,
        #[arg(long)]
        version: u64,
    },
}

fn input(file: &Path) -> Result<Value> {
    let content = if file == Path::new("-") {
        super::stdin()?
    } else {
        ensure!(
            file.metadata()?.len() <= 8 * 1024 * 1024,
            "Plan exceeds 8 MiB"
        );
        std::fs::read_to_string(file)?
    };
    ensure!(content.len() <= 8 * 1024 * 1024, "Plan exceeds 8 MiB");
    Ok(serde_json::from_str(&content)?)
}

// Clients can edit the output of show without reconstructing the plan.
// Only selectors and destinations can change. The service reloads identity,
// permissions, receipts and checks from its own copy.
fn revision(file: &Path, id: &str, version: u64) -> Result<Value> {
    let mut value = input(file)?;
    if value.get("id").is_some() {
        ensure!(
            value["id"] == id && value["version"] == version,
            "Conflict: review ID or version changed"
        );
        if let Some(rows) = value["operations"].as_array_mut() {
            for row in rows.iter_mut().filter_map(Value::as_object_mut) {
                for key in ["completed", "conflict", "undone", "warnings"] {
                    row.remove(key);
                }
            }
        }
        return Ok(json!({"title": value["title"], "operations": value["operations"]}));
    }
    Ok(value)
}

impl Changes {
    pub fn request(&self) -> Result<Value> {
        Ok(match self {
            Self::Plan { file } => {
                json!({"op":"changes","action":"plan","source":"cli","cwd":std::env::current_dir()?,"plan":input(file)?})
            }
            Self::List => json!({"op":"changes","action":"list"}),
            Self::Show { id } => json!({"op":"changes","action":"show","id":id}),
            Self::Revise { id, version, file } => {
                json!({
                    "op": "changes", "action": "revise",
                    "id": id, "version": version,
                    "cwd": std::env::current_dir()?,
                    "plan": revision(file, id, *version)?
                })
            }
            Self::Apply {
                id,
                version,
                confirm,
            } => {
                ensure!(*confirm, "Review the change set and pass --confirm");
                json!({"op":"changes","action":"apply","id":id,"version":version,"confirm":true})
            }
            Self::Undo { id } => json!({"op":"changes","action":"undo","id":id}),
            Self::Remaining { id } => json!({"op":"changes","action":"remaining","id":id}),
            Self::Reject { id, version } => {
                json!({"op":"changes","action":"reject","id":id,"version":version})
            }
        })
    }
}
