//! Discovery uses file metadata only. Never probe a user's
//! configured servers, start a model session or require provider sign-in.
use super::*;
use crate::providers;
use std::{env, path::PathBuf};

struct Agent {
    id: &'static str,
    command: &'static str,
    app: &'static str,
    local: &'static str,
}
const AGENTS: &[Agent] = &[
    Agent {
        id: "codex",
        command: "codex",
        app: "Codex",
        local: "",
    },
    Agent {
        id: "claude",
        command: "claude",
        app: "",
        local: "",
    },
    Agent {
        id: "claude-desktop",
        command: "",
        app: "Claude",
        local: "",
    },
    Agent {
        id: "grok",
        command: "grok",
        app: "Grok Build",
        local: ".grok/bin/grok",
    },
    Agent {
        id: "antigravity",
        command: "agy",
        app: "Antigravity",
        local: ".antigravity/bin/agy",
    },
    Agent {
        id: "opencode",
        command: "opencode",
        app: "OpenCode",
        local: ".opencode/bin/opencode",
    },
    Agent {
        id: "pi",
        command: "pi",
        app: "",
        local: ".pi/agent/bin/pi",
    },
    Agent {
        id: "cursor",
        command: "cursor",
        app: "Cursor",
        local: "",
    },
    Agent {
        id: "vscode",
        command: "code",
        app: "Visual Studio Code",
        local: "",
    },
    Agent {
        id: "gemini",
        command: "gemini",
        app: "",
        local: "",
    },
    Agent {
        id: "kimi",
        command: "kimi",
        app: "",
        local: ".kimi-code/bin/kimi",
    },
    Agent {
        id: "hermes",
        command: "hermes",
        app: "",
        local: ".hermes/venv/bin/hermes",
    },
    Agent {
        id: "zed",
        command: "zed",
        app: "Zed",
        local: "",
    },
    Agent {
        id: "windsurf",
        command: "windsurf",
        app: "Windsurf",
        local: "",
    },
    Agent {
        id: "custom",
        command: "",
        app: "",
        local: "",
    },
];
pub(super) fn known(id: &str) -> bool {
    AGENTS.iter().any(|a| a.id == id)
}
pub(super) fn direct(id: &str) -> bool {
    matches!(
        id,
        "codex" | "claude" | "grok" | "antigravity" | "opencode" | "pi" | "cursor"
    ) || (cfg!(target_os = "macos") && id == "claude-desktop")
}
pub(super) fn home() -> Result<PathBuf> {
    Ok(PathBuf::from(
        env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .context("No user home directory")?,
    ))
}
impl Agent {
    fn bundle(&self, home: &Path) -> Option<PathBuf> {
        if !cfg!(target_os = "macos") || self.app.is_empty() {
            return None;
        }
        [home.join("Applications"), PathBuf::from("/Applications")]
            .into_iter()
            .map(|dir| dir.join(format!("{}.app", self.app)))
            .find(|p| p.join("Contents/Info.plist").is_file())
    }
    fn cli(&self, home: &Path, saved: &Value) -> Option<PathBuf> {
        if self.command.is_empty() {
            return None;
        }
        if matches!(self.id, "codex" | "claude" | "opencode")
            && let Some(path) = saved[self.id]["command"].as_str().filter(|p| !p.is_empty())
        {
            return providers::executable(Path::new(path)).then(|| PathBuf::from(path));
        }
        providers::find(self.command)
            .or_else(|| {
                if self.local.is_empty() {
                    return None;
                }
                let path = home.join(format!("{}{}", self.local, env::consts::EXE_SUFFIX));
                providers::executable(&path).then_some(path)
            })
            .or_else(|| {
                let path = self
                    .bundle(home)?
                    .join("Contents/Resources")
                    .join(self.command);
                (self.id == "codex" && providers::executable(&path)).then_some(path)
            })
    }
}
pub(super) fn executable(db: &Store, id: &str) -> Result<PathBuf> {
    let agent = AGENTS
        .iter()
        .find(|a| a.id == id && direct(id))
        .context("Use manual setup")?;
    agent
        .cli(&home()?, &db.setting("providers")?)
        .context("Client executable unavailable. Refresh detection or use manual setup.")
}
pub(super) fn list(db: &Store) -> Result<Value> {
    let home = home()?;
    let saved = db.setting("providers")?;
    let mut items = Vec::new();
    for a in AGENTS {
        let desktop = a.bundle(&home).is_some();
        let cli = a.cli(&home, &saved).is_some();
        // Editor installs don't always expose the cursor shell command.
        let settings = a.id == "cursor" && home.join(".cursor/mcp.json").is_file();
        let direct = direct(a.id);
        let automatic = direct
            && (cli
                || settings
                || (desktop && matches!(a.id, "claude-desktop" | "antigravity" | "cursor")));
        items.push(
            json!({"id":a.id, "desktop":desktop, "cli":cli, "settings":settings,
            "direct":direct, "automatic":automatic}),
        );
    }
    Ok(json!(items))
}
