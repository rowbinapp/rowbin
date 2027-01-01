//! Client-specific instructions for both Settings and the local setup CLI.
use super::*;

fn quote(arg: &str) -> String {
    let escape = if cfg!(windows) { "''" } else { "'\\''" };
    format!("'{}'", arg.replace('\'', escape))
}

pub(super) fn instructions(g: &Value, cfg: &Value) -> Result<Value> {
    let client = required(g, "client")?;
    let name = required(g, "name")?;
    let add = match client {
        "codex" => "codex mcp add",
        "claude" => "claude mcp add --scope user --transport stdio",
        "grok" => "grok mcp add",
        "antigravity" => "agy mcp add",
        "pi" => "pi mcp add",
        "opencode" => "opencode mcp add --global",
        "kimi" => "kimi mcp add --transport stdio",
        _ => "",
    };
    if !add.is_empty() {
        let shell = if cfg!(windows) {
            "PowerShell"
        } else {
            "Terminal"
        };
        let mut command = vec![quote(required(cfg, "command")?)];
        command.extend(mcp::args(cfg)?.iter().map(|a| quote(a)));
        return Ok(json!({
            "guide":format!("Run this command in {shell}."),
            "snippet":format!("{add} {} -- {}", quote(name), command.join(" ")),
        }));
    }
    let (key, hint) = match client {
        "claude-desktop" => (
            "mcpServers",
            "In Claude Desktop developer settings, open the configuration file.",
        ),
        "cursor" => (
            "mcpServers",
            "Open your user MCP configuration in Cursor settings.",
        ),
        "vscode" => (
            "servers",
            "Run MCP: Open User Configuration in the Command Palette.",
        ),
        "gemini" => ("mcpServers", "Open ~/.gemini/settings.json."),
        "hermes" => (
            "mcp_servers",
            "Open your Hermes config.yaml. The JSON below is also valid YAML.",
        ),
        "zed" => ("context_servers", "Open the Zed settings JSON file."),
        "windsurf" => (
            "mcpServers",
            "Open the raw MCP configuration in Windsurf settings.",
        ),
        _ => ("mcpServers", "Open your client's MCP configuration."),
    };
    let mut entry = cfg.clone();
    if client == "vscode" {
        entry["type"] = json!("stdio");
    }
    Ok(json!({
        "guide":format!("{hint} Merge this entry with your existing servers."),
        "snippet":serde_json::to_string_pretty(&json!({(key):{(name):entry}}))?,
    }))
}
