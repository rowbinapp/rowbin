//! Terminal presentation and selection only. The workspace service owns grants
//! and all reads and writes to client configurations.
use anyhow::{Context, Result, ensure};
use clap::{Args, Subcommand};
use rowbin::store::required;
use rowbin_transport::call;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};

static LABELS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("sharing/labels.json")).expect("Invalid MCP labels")
});

#[derive(Subcommand)]
pub enum Setup {
    /// Connect a client to a folder. Run 'rowbin mcp clients' for identifiers.
    Install(Install),
    /// Show agent identifiers, detection and registration support.
    Clients,
    /// List folders shared by Rowbin, including manually configured connections.
    Connections,
    /// Check Rowbin tools and automatic registration without modifying the client.
    Verify(Target),
    /// Revoke one connection and remove its matching automatic registration.
    Uninstall {
        #[command(flatten)]
        target: Target,
        /// Confirm revocation without prompting.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Args)]
pub struct Install {
    client: String,
    /// Existing folder to share, including its subfolders.
    #[arg(long)]
    folder: Option<PathBuf>,
    /// Review the scope without granting access or configuring the client.
    #[arg(long)]
    print: bool,
    /// Confirm access to the explicitly chosen folder without prompting.
    #[arg(long, requires = "folder", conflicts_with = "print")]
    yes: bool,
    /// Generate private setup instructions without editing client settings.
    #[arg(long)]
    manual: bool,
}

#[derive(Args)]
pub struct Target {
    client: String,
    /// Select one shared folder.
    #[arg(long, conflicts_with = "name")]
    folder: Option<PathBuf>,
    /// Select a connection by the name shown in 'rowbin mcp connections'.
    #[arg(long)]
    name: Option<String>,
}

async fn shares() -> Result<Vec<Value>> {
    let mut result = call(json!({"op":"shareList","summary":true})).await?;
    Ok(std::mem::take(
        result["items"]
            .as_array_mut()
            .context("Missing connections")?,
    ))
}

impl Target {
    async fn resolve(&self) -> Result<Value> {
        let root = self
            .folder
            .as_deref()
            .map(folder_path)
            .transpose()?
            .map(|path| path.canonicalize().unwrap_or(path));
        let mut matches = shares().await?.into_iter().filter(|s| {
            s["client"] == self.client
                && self.name.as_ref().is_none_or(|n| s["name"] == *n)
                && root
                    .as_ref()
                    .is_none_or(|p| s["root"].as_str().map(Path::new) == Some(p))
        });
        let share = matches
            .next()
            .context("No matching connection. Run rowbin mcp connections.")?;
        ensure!(
            matches.next().is_none(),
            "Multiple connections. Choose --folder or --name from rowbin mcp connections."
        );
        Ok(share)
    }

    async fn uninstall(&self, yes: bool, structured: bool) -> Result<Value> {
        let share = self.resolve().await?;
        let name = required(&share, "name")?;
        let root = required(&share, "root")?;
        if !yes {
            ensure!(
                interactive(structured),
                "Pass --yes to confirm revocation of {name}."
            );
            println!("{} · {name}\nFolder  {}", self.client, terminal_path(root));
            println!(
                "Revocation stops jobs, invalidates pending changes and discards draft charts."
            );
            confirm("Revoke this connection?")?;
        }
        let mut result = call(json!({
            "op":"shareRemove","id":share["id"],"version":share["version"],
        }))
        .await?;
        result["status"] = json!("revoked");
        result["name"] = json!(name);
        result["client"] = json!(self.client);
        result["folder"] = json!(root);
        let next = if result["removed"] == true {
            "Registration removed.".to_owned()
        } else {
            format!("Remove {name} from your client if it is still listed.")
        };
        if structured {
            result["next"] = json!(next);
            return Ok(result);
        }
        println!("Access revoked for {name}. {next}");
        Ok(Value::Null)
    }
}

async fn connections(structured: bool) -> Result<Value> {
    let mut items = Vec::new();
    for share in shares().await? {
        let manual = share["manual"] == true;
        items.push(json!({
            "name":share["name"], "client":share["client"], "folder":share["root"], "manual":manual,
        }));
        if !structured {
            let mode = if manual { "Manual" } else { "Automatic" };
            println!(
                "{:18} {:20} {mode:12} {}",
                required(&share, "client")?,
                required(&share, "name")?,
                terminal_path(required(&share, "root")?)
            );
        }
    }
    if structured {
        return Ok(Value::Array(items));
    }
    if items.is_empty() {
        println!("No shared folders. Run rowbin mcp clients to get started.");
    }
    Ok(Value::Null)
}

// Folder names can contain line breaks and terminal control sequences.
fn terminal_path(path: &str) -> String {
    if path.contains(char::is_control) {
        format!("{path:?}")
    } else {
        path.to_owned()
    }
}

fn prompt(message: &str) -> Result<String> {
    print!("{message} ");
    io::stdout().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

fn confirm(message: &str) -> Result<()> {
    let answer = prompt(&format!("{message} [y/N]"))?;
    ensure!(
        matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes"),
        "Cancelled"
    );
    Ok(())
}

fn folder_path(path: &Path) -> Result<PathBuf> {
    ensure!(!path.as_os_str().is_empty(), "Choose a folder");
    if let Ok(rest) = path.strip_prefix("~") {
        return Ok(std::env::home_dir()
            .context("Cannot resolve home folder")?
            .join(rest));
    }
    Ok(std::path::absolute(path)?)
}

fn interactive(structured: bool) -> bool {
    !structured && io::stdin().is_terminal() && io::stdout().is_terminal()
}

fn connection_result(
    share: &Value,
    checked: &Value,
    status: &str,
    structured: bool,
) -> Result<Value> {
    let client = required(share, "client")?;
    let manual = checked["registered"] != true;
    let mut result = json!({
        "status":if manual { "manual" } else { status },
        "client":client, "name":share["name"], "folder":share["root"],
        "manual":manual, "registered":checked["registered"], "serverVerified":checked["verified"],
        "verified":!manual && checked["verified"] == true,
        "tools":checked["tools"], "next":LABELS["restart"][client],
    });
    if manual && status != "verified" {
        result["instructions"] = share["instructions"].clone();
    }
    if structured {
        return Ok(result);
    }
    show_result(&result)?;
    Ok(Value::Null)
}

fn show_result(data: &Value) -> Result<()> {
    let name = required(data, "name")?;
    let client = required(data, "client")?;
    if data["manual"] == true {
        println!(
            "Manual setup for {name} · {} Rowbin tools verified. Client registration unconfirmed.",
            data["tools"]
        );
        if let Some(instructions) = data.get("instructions") {
            println!(
                "{} Keep these details private.\n{}",
                required(instructions, "guide")?,
                required(instructions, "snippet")?
            );
        }
    } else {
        println!("✓ Registered {name} · {} tools verified", data["tools"]);
    }
    println!("{}", required(data, "next")?);
    println!("Try “Use the Rowbin MCP connection {name} to list my shared files.”");
    println!("Revoke with rowbin mcp uninstall {client} --name {name}");
    Ok(())
}

fn review(client: &str, plan: &Value, manual: bool) -> Value {
    let share = &plan["share"];
    let agent = &plan["agent"];
    let existing = !share.is_null();
    let selected = |kind: &str| {
        share["selected"][kind]
            .as_object()
            .map(|entries| entries.keys().collect::<Vec<_>>())
            .unwrap_or_default()
    };
    json!({
        "status":"preview", "client":client, "folder":plan["root"], "scope":"user",
        "existing":existing, "name":share["name"],
        "manual":manual || share["manual"] == true || agent["direct"] != true,
        "available":agent["automatic"],
        "defaultPermissions":!existing || (share["policy"] == plan["defaults"]
            && share["otherFiles"] != true && share["projects"].as_array().is_none_or(Vec::is_empty)),
        "policy":if existing { &share["policy"] } else { &plan["defaults"] },
        "projects":share["projects"].as_array().map_or(0, Vec::len),
        "otherFiles":share["otherFiles"] == true,
        "commands":selected("commands"), "servers":selected("servers"),
    })
}

fn show_review(data: &Value) -> Result<()> {
    let client = required(data, "client")?;
    let label = LABELS["names"][client].as_str().unwrap_or(client);
    let mode = if data["manual"] == true {
        "Manual setup"
    } else if data["available"] == true {
        "Automatic registration"
    } else {
        "Not detected · use --manual"
    };
    println!("{label} · {mode}");
    println!(
        "Folder  {}",
        terminal_path(data["folder"].as_str().unwrap_or("Choose with --folder"))
    );
    println!("Includes supported files in this folder and its subfolders.");
    if data["existing"] == true {
        println!(
            "Reuse {} with its current permissions.",
            required(data, "name")?
        );
    }
    if data["defaultPermissions"] == true {
        println!("Allow      Read files, drafts and history, analyze data and propose edits");
        println!("Ask first  Create, edit, move, trash, restore, export or replace files");
        println!("           Use AI and enrichment");
        println!("Block      Local commands and other MCP servers");
    } else {
        show_permissions(data)?;
    }
    println!("User-level access applies across projects. Other apps can import it.");
    println!("Shared content may reach the agent's AI provider.");
    Ok(())
}

fn show_permissions(data: &Value) -> Result<()> {
    if data["otherFiles"] == true {
        println!("Includes names and metadata for other file types.");
    }
    if data["projects"] != 0 {
        println!("Shared projects  {}", data["projects"]);
    }
    for (key, label) in [
        ("commands", "Selected commands"),
        ("servers", "Selected MCP servers"),
    ] {
        if let Some(names) = data[key].as_array().filter(|values| !values.is_empty()) {
            let names = names
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            println!("{label}  {}", terminal_path(&names));
        }
    }
    for (level, title) in [("allow", "Allow"), ("ask", "Ask first"), ("deny", "Block")] {
        let actions = LABELS["permissions"]
            .as_object()
            .context("Missing permissions")?
            .iter()
            .filter(|(key, _)| {
                data["policy"][key.as_str()] == level
                    && (!key.starts_with("project") || data["projects"] != 0)
            })
            .filter_map(|(_, v)| v.as_str())
            .collect::<Vec<_>>();
        for (i, line) in actions.chunks(2).enumerate() {
            let prefix = if i == 0 { title } else { "" };
            println!("{prefix:10} {}", line.join(" · "));
        }
    }
    Ok(())
}

async fn clients(structured: bool) -> Result<Value> {
    let mut agents = call(json!({"op":"shareClients"})).await?;
    for agent in agents.as_array_mut().context("Missing clients")? {
        let id = required(agent, "id")?;
        let label = LABELS["names"][id].as_str().unwrap_or(id);
        if !structured {
            let mode = if agent["automatic"] == true {
                "Automatic"
            } else if agent["direct"] == true {
                "Not detected · use --manual"
            } else {
                "Manual"
            };
            println!("{id:18} {label:20} {mode}");
        }
        agent["label"] = json!(label);
    }
    Ok(if structured { agents } else { Value::Null })
}

impl Install {
    async fn run(&self, structured: bool) -> Result<Value> {
        ensure!(
            self.print || self.yes || interactive(structured),
            "Review access with --print and pass --folder and --yes to confirm"
        );
        let mut root = self.folder.as_deref().map(folder_path).transpose()?;
        if root.is_none() && !self.print {
            let path = prompt("Folder to share:")?;
            ensure!(!path.trim().is_empty(), "Cancelled");
            root = Some(folder_path(Path::new(&path))?);
        }
        let plan = call(json!({"op":"sharePreview","client":self.client,"root":root})).await?;
        let data = review(&self.client, &plan, self.manual);
        if !structured {
            show_review(&data)?;
        }
        if self.print {
            if structured {
                return Ok(data);
            }
            println!("Preview only. No access granted.");
            return Ok(Value::Null);
        }
        let manual = data["manual"] == true;
        ensure!(
            manual || data["available"] == true,
            "Client unavailable. Check rowbin mcp clients or use --manual."
        );
        if !self.yes {
            confirm(if manual {
                "Prepare this connection for manual setup?"
            } else {
                "Connect and verify?"
            })?;
        }
        let share = &plan["share"];
        if share.is_null() {
            let checked = call(json!({
                "op":"shareConnect","client":self.client,"root":plan["root"],
                "reviewedFolder":plan["folder"],"manual":manual,
            }))
            .await?;
            connection_result(&checked["share"], &checked, "installed", structured)
        } else {
            // Reinstall never rewrites permissions or invalidates draft work.
            let checked = call(json!({
                "op":"shareInstall","id":share["id"],"version":share["version"],"manual":manual,
            }))
            .await?;
            connection_result(share, &checked, "reused", structured)
        }
    }
}

impl Setup {
    pub async fn run(&self, structured: bool) -> Result<Value> {
        match self {
            Self::Clients => clients(structured).await,
            Self::Connections => connections(structured).await,
            Self::Install(install) => install.run(structured).await,
            Self::Uninstall { target, yes } => target.uninstall(*yes, structured).await,
            Self::Verify(target) => {
                let share = target.resolve().await?;
                let checked = call(json!({
                    "op":"shareVerify","id":share["id"],"version":share["version"]
                }))
                .await?;
                connection_result(&share, &checked, "verified", structured)
            }
        }
    }
}
