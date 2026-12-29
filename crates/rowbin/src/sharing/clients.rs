use super::*;
use crate::providers;
use std::{process::Output, time::Duration};

fn config(g: &Value) -> Result<Value> {
    #[cfg(target_os = "linux")]
    if let Some(app) = std::env::var_os("APPIMAGE") {
        let app = Path::new(&app);
        ensure!(app.is_absolute() && app.is_file(), "Missing AppImage");
        return Ok(json!({"command":app,"args":["--cli","mcp","serve","--share",g["id"]]}));
    }
    let exe = std::env::current_exe()?;
    Ok(json!({"command":exe,"args":["mcp","serve","--share",g["id"]]}))
}
pub(super) fn describe(mut g: Value) -> Result<Value> {
    g["config"] = config(&g)?;
    Ok(g)
}
async fn run(db: &Store, g: &Value, action: &str) -> Result<Output> {
    let client = required(g, "client")?;
    ensure!(
        matches!(client, "codex" | "claude"),
        "Use manual configuration for this client"
    );
    let profile = providers::get(db, client)?;
    let exe = Path::new(
        required(&profile, "command")
            .context("Install the selected CLI or copy the configuration")?,
    );
    let mut cmd = providers::command(exe);
    cmd.current_dir(rowbin_transport::home()?)
        .args(["mcp", action]);
    if client == "claude" && matches!(action, "add" | "remove") {
        cmd.args(["--scope", "user"]);
    }
    if client == "claude" && action == "add" {
        cmd.args(["--transport", "stdio"]);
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
    Ok(tokio::time::timeout(Duration::from_secs(35), cmd.output())
        .await
        .context("Client registration timed out")??)
}
fn matches_registration(g: &Value, out: &Output) -> Result<bool> {
    let raw = String::from_utf8_lossy(&out.stdout);
    let cfg = config(g)?;
    if g["client"] == "codex" {
        let item: Value = serde_json::from_str(&raw)?;
        let t = &item["transport"];
        return Ok(t["command"] == cfg["command"] && t["args"] == cfg["args"]);
    }
    Ok(raw.lines().any(|l| {
        l.trim()
            .strip_prefix("Command: ")
            .is_some_and(|s| cfg["command"] == s)
    }) && raw.lines().any(|l| {
        l.trim()
            .strip_prefix("Args: ")
            .is_some_and(|s| s == mcp::args(&cfg).unwrap_or_default().join(" "))
    }))
}
pub(super) async fn verify(db: &Store, g: Value, install: bool) -> Result<Value> {
    let mut cfg = config(&g)?;
    cfg["name"] = g["name"].clone();
    let tools = mcp::external(&cfg, None).await?;
    ensure!(
        tools.as_array().is_some_and(|list| !list.is_empty()),
        "Could not verify the bundled MCP server"
    );
    if g["client"] != "custom" {
        let mut info = run(db, &g, "get").await?;
        if install && !info.status.success() {
            let out = run(db, &g, "add").await?;
            ensure!(
                out.status.success(),
                "Client rejected installation. Check its configuration."
            );
            info = run(db, &g, "get").await?;
        }
        ensure!(
            info.status.success() && matches_registration(&g, &info)?,
            "No matching client registration. Check the command and restart the client."
        );
    }
    Ok(json!({"tools":tools.as_array().unwrap().len(),"verified":true}))
}
pub(super) async fn remove(db: &Store, g: &Value) -> Result<Value> {
    if g["client"] == "custom" {
        return Ok(json!({"revoked":true,"removed":false}));
    }
    let removed = async {
        let info = run(db, g, "get").await?;
        if !info.status.success() || !matches_registration(g, &info)? {
            return Ok::<_, anyhow::Error>(false);
        }
        Ok(run(db, g, "remove").await?.status.success())
    }
    .await
    .unwrap_or(false);
    Ok(json!({"revoked":true,"removed":removed}))
}
