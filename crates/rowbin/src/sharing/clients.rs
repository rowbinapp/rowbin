use super::*;
use crate::{providers, store};
use std::{env, fs, path::PathBuf, process::Output, time::Duration};

fn config(g: &Value) -> Result<Value> {
    let appimage = if cfg!(target_os = "linux") {
        env::var_os("APPIMAGE").map(PathBuf::from)
    } else {
        None
    };
    if let Some(app) = &appimage {
        ensure!(app.is_absolute() && app.is_file(), "Missing AppImage");
    }
    let profile = (g["pinnedProfile"] == true)
        .then(rowbin_transport::home)
        .transpose()?;
    Ok(stdio_config(
        required(g, "id")?,
        &env::current_exe()?,
        appimage.as_deref(),
        profile.as_deref(),
        cfg!(windows),
    ))
}

// Keep each argument separate. The client launches the server without a shell.
fn stdio_config(
    id: &str,
    executable: &Path,
    appimage: Option<&Path>,
    profile: Option<&Path>,
    windows: bool,
) -> Value {
    let mut command = appimage.unwrap_or(executable);
    let mut args = Vec::new();
    if appimage.is_some() {
        args.push(json!("--cli"));
    }
    args.extend([json!("mcp"), json!("serve"), json!("--share"), json!(id)]);
    // Clients launched independently of the app don't inherit its custom profile.
    if let Some(home) = profile {
        if windows {
            args.extend([json!("--profile"), json!(home)]);
        } else {
            args.insert(0, json!(command));
            args.insert(0, json!(format!("ROWBIN_HOME={}", home.display())));
            command = Path::new("/usr/bin/env");
        }
    }
    json!({"command":command, "args":args})
}
pub(super) fn describe(mut g: Value) -> Result<Value> {
    g["config"] = config(&g)?;
    g["instructions"] = manual::instructions(&g, &g["config"])?;
    Ok(g)
}

async fn run(db: &Store, g: &Value, action: &str) -> Result<Output> {
    let client = required(g, "client")?;
    let mut cmd = providers::command(&discovery::executable(db, client)?);
    cmd.current_dir(rowbin_transport::home()?)
        .args(["mcp", action]);
    if client == "claude" && action != "get" {
        cmd.args(["--scope", "user"]);
    }
    if action == "add" {
        match client {
            "claude" => {
                cmd.args(["--transport", "stdio"]);
            }
            "opencode" => {
                cmd.arg("--global");
            }
            _ => {}
        }
    }
    cmd.arg(required(g, "name")?);
    if action == "add" {
        let cfg = config(g)?;
        cmd.arg("--")
            .arg(required(&cfg, "command")?)
            .args(mcp::args(&cfg)?);
    }
    if action == "get" && client == "codex" {
        cmd.arg("--json");
    }
    Ok(tokio::time::timeout(Duration::from_secs(30), cmd.output())
        .await
        .context("Client registration timed out")??)
}

#[derive(PartialEq)]
enum State {
    Missing,
    Matching,
    Conflict,
}
fn compare(matches: bool) -> State {
    if matches {
        State::Matching
    } else {
        State::Conflict
    }
}

// Only query the named registration. Listing all servers in some clients
// launches unrelated tools, so inspect the single local config entry instead.
async fn state(db: &Store, g: &Value) -> Result<State> {
    let cfg = config(g)?;
    let client = required(g, "client")?;
    if matches!(client, "codex" | "claude") {
        let out = run(db, g, "get").await?;
        if !out.status.success() {
            ensure!(
                String::from_utf8_lossy(&out.stderr).contains("No MCP server named"),
                "Could not read client registration. Check your client configuration."
            );
            return Ok(State::Missing);
        }
        let raw = String::from_utf8_lossy(&out.stdout);
        if client == "codex" {
            let item: Value = serde_json::from_str(&raw)?;
            let t = &item["transport"];
            return Ok(compare(
                item["enabled"] != false
                    && t["command"] == cfg["command"]
                    && t["args"] == cfg["args"],
            ));
        }
        let args = mcp::args(&cfg)?.join(" ");
        return Ok(compare(
            raw.lines().any(|l| {
                l.trim()
                    .strip_prefix("Command: ")
                    .is_some_and(|s| cfg["command"] == s)
            }) && raw
                .lines()
                .any(|l| l.trim().strip_prefix("Args: ") == Some(&args)),
        ));
    }
    let file = ClientFile::read(client)?;
    Ok(file.state(g, &cfg))
}

struct ClientFile {
    path: PathBuf,
    revision: String,
    data: Value,
}
impl ClientFile {
    fn read(client: &str) -> Result<Self> {
        let home = discovery::home()?;
        let path = match client {
            "claude-desktop" => {
                home.join("Library/Application Support/Claude/claude_desktop_config.json")
            }
            "cursor" => home.join(".cursor/mcp.json"),
            "antigravity" => home.join(".gemini/config/mcp_config.json"),
            "pi" => home.join(".pi/agent/mcp.json"),
            "grok" => home.join(".grok/config.toml"),
            "opencode" => {
                let base = env::var_os("XDG_CONFIG_HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join(".config"))
                    .join("opencode");
                let json = base.join("opencode.json");
                let comments = base.join("opencode.jsonc");
                ensure!(
                    !comments.try_exists()? || !json.try_exists()?,
                    "Multiple OpenCode configuration files. Use manual setup."
                );
                if comments.try_exists()? {
                    comments
                } else {
                    json
                }
            }
            _ => bail!("Use manual setup for this agent"),
        };
        ensure!(
            path.is_absolute()
                && !path.is_symlink()
                && !path.parent().is_some_and(Path::is_symlink),
            "Use manual setup for linked configuration files."
        );
        let (revision, data) = if path.try_exists()? {
            let bytes = fs::read(&path)?;
            let data: Value = if client == "grok" {
                toml::from_str(std::str::from_utf8(&bytes)?).map_err(|_| {
                    anyhow::anyhow!("Cannot read Grok configuration. Use manual setup.")
                })?
            } else {
                serde_json::from_slice(&bytes).map_err(|_| {
                    anyhow::anyhow!("Cannot safely update this configuration. Use manual setup.")
                })?
            };
            ensure!(data.is_object(), "Invalid client configuration");
            (store::hash(&bytes), data)
        } else {
            (String::new(), json!({}))
        };
        Ok(Self {
            path,
            revision,
            data,
        })
    }
    fn entries(&self, client: &str) -> &Value {
        match client {
            "grok" => &self.data["mcp_servers"],
            "opencode" => self.data["mcp"].get("servers").unwrap_or(&self.data["mcp"]),
            _ => &self.data["mcpServers"],
        }
    }
    fn state(&self, g: &Value, cfg: &Value) -> State {
        let client = g["client"].as_str().unwrap();
        let entries = self.entries(client);
        if !entries.is_null() && !entries.is_object() {
            return State::Conflict;
        }
        let Some(item) = entries.get(g["name"].as_str().unwrap()) else {
            return State::Missing;
        };
        if item["enabled"] == false || item["disabled"] == true {
            return State::Conflict;
        }
        if client == "opencode" {
            let mut argv = vec![cfg["command"].clone()];
            argv.extend_from_slice(cfg["args"].as_array().unwrap());
            compare(item["type"] == "local" && item["command"] == Value::Array(argv))
        } else {
            compare(item["command"] == cfg["command"] && item["args"] == cfg["args"])
        }
    }
    // Claude Desktop, Cursor and standalone Antigravity accept mcpServers JSON.
    // OpenCode has no remove command. Only drop a matching Rowbin entry.
    fn update(mut self, g: &Value, add: bool) -> Result<()> {
        let cfg = config(g)?;
        let name = required(g, "name")?;
        let client = required(g, "client")?;
        let expected = if add { State::Missing } else { State::Matching };
        ensure!(
            self.state(g, &cfg) == expected,
            "Client configuration changed. Retry setup."
        );
        if add {
            ensure!(
                matches!(client, "claude-desktop" | "cursor" | "antigravity"),
                "Use the client CLI"
            );
            if self.data.get("mcpServers").is_none() {
                self.data["mcpServers"] = json!({});
            }
            self.data["mcpServers"]
                .as_object_mut()
                .context("Invalid server configuration")?
                .insert(name.into(), cfg);
            fs::create_dir_all(self.path.parent().unwrap())?;
        } else {
            let entries = if client == "opencode" {
                if self.data["mcp"].get("servers").is_some() {
                    &mut self.data["mcp"]["servers"]
                } else {
                    &mut self.data["mcp"]
                }
            } else {
                &mut self.data["mcpServers"]
            };
            entries
                .as_object_mut()
                .context("Missing registrations")?
                .remove(name);
        }
        store::persist(
            &self.path,
            &self.revision,
            &serde_json::to_vec_pretty(&self.data)?,
        )
    }
}
fn use_file(db: &Store, client: &str, add: bool) -> bool {
    matches!(client, "claude-desktop" | "cursor")
        || (client == "antigravity" && discovery::executable(db, client).is_err())
        || (client == "opencode" && !add)
}
async fn change(db: &Store, g: &Value, add: bool) -> Result<()> {
    let client = required(g, "client")?;
    if use_file(db, client, add) {
        return ClientFile::read(client)?.update(g, add);
    }
    let out = run(db, g, if add { "add" } else { "remove" }).await?;
    ensure!(
        out.status.success(),
        "Client rejected registration. Check the installed version or use manual setup."
    );
    Ok(())
}
pub(super) async fn verify(db: &Store, g: &Value, install: bool) -> Result<Value> {
    let mut cfg = config(g)?;
    cfg["name"] = g["name"].clone();
    let tools = mcp::external(&cfg, None).await?;
    let count = tools.as_array().map_or(0, Vec::len);
    ensure!(count > 0, "Could not verify the bundled MCP server");
    let direct = discovery::direct(required(g, "client")?) && g["manual"] != true;
    if direct {
        let mut current = state(db, g).await?;
        if install && current == State::Missing {
            change(db, g, true).await?;
            current = state(db, g).await?;
        }
        ensure!(
            current == State::Matching,
            "No matching active registration. Check the command in your client. Existing entries were left in place."
        );
    }
    Ok(json!({"tools":count,"verified":true,"registered":direct}))
}
pub(super) async fn remove(db: &Store, g: &Value) -> Result<Value> {
    let removed = async {
        if g["manual"] == true
            || !discovery::direct(required(g, "client")?)
            || state(db, g).await? != State::Matching
        {
            return Ok::<_, anyhow::Error>(false);
        }
        change(db, g, false).await?;
        Ok(state(db, g).await? == State::Missing)
    }
    .await
    .unwrap_or(false);
    Ok(json!({"revoked":true,"removed":removed}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_launcher_uses_a_grant_and_keeps_paths_intact() {
        let exe = Path::new("/My Apps/Rowbin.app/Contents/MacOS/rowbin");
        assert_eq!(
            stdio_config("grant", exe, None, None, false),
            json!({"command":exe, "args":["mcp","serve","--share","grant"]})
        );
        let windows = Path::new(r"C:\Program Files\Rowbin\rowbin.exe");
        let profile = Path::new(r"C:\Users\Other User\Rowbin");
        assert_eq!(
            stdio_config("grant", windows, None, Some(profile), true),
            json!({"command":windows, "args":["mcp","serve","--share","grant","--profile",profile]})
        );
    }

    #[test]
    fn appimage_launcher_persists_the_image_instead_of_its_temporary_mount() {
        let exe = Path::new("/tmp/.mount_xyz/usr/bin/rowbin");
        let image = Path::new("/opt/My Apps/Rowbin.AppImage");
        assert_eq!(
            stdio_config("grant", exe, Some(image), None, false),
            json!({"command":image, "args":["--cli","mcp","serve","--share","grant"]})
        );
        assert_eq!(
            stdio_config(
                "grant",
                exe,
                Some(image),
                Some(Path::new("/my profile")),
                false
            ),
            json!({"command":"/usr/bin/env", "args":["ROWBIN_HOME=/my profile",image,"--cli","mcp","serve","--share","grant"]})
        );
    }
}
