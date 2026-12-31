//! Provider credentials stay in their owner's CLI, or the user's system credential store.
mod catalog;
mod harness;
mod http;
use crate::{
    credentials,
    jobs::Job,
    mcp,
    store::{Store, required},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{process::Command, time::timeout};

const AGENTS: [(&str, &str, &str); 3] = [
    ("codex", "Codex", "codex login"),
    ("claude", "Claude Code", "claude auth login"),
    ("opencode", "OpenCode", "opencode auth login"),
];
fn directories() -> Vec<PathBuf> {
    let mut list = vec![];
    if let Some(home) = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        for dir in [".local/bin", ".bun/bin", ".opencode/bin", ".cargo/bin"] {
            list.push(Path::new(&home).join(dir));
        }
        let nvm = Path::new(&home).join(".nvm/versions/node");
        if let Ok(items) = std::fs::read_dir(nvm) {
            let mut paths: Vec<_> = items.flatten().map(|e| e.path().join("bin")).collect();
            paths.sort();
            list.extend(paths.into_iter().rev());
        }
    }
    #[cfg(unix)]
    list.extend(
        [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
        .map(PathBuf::from),
    );
    if let Some(path) = env::var_os("PATH") {
        list.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
    }
    list
}
pub fn executable(path: &Path) -> bool {
    #[cfg(windows)]
    {
        path.is_absolute()
            && path.is_file()
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_absolute()
            && path.is_file()
            && path
                .metadata()
                .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
}
pub(crate) fn find(name: &str) -> Option<PathBuf> {
    directories()
        .into_iter()
        .map(|dir| dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)))
        .find(|p| executable(p))
}
/// Provider harnesses run in a clean scratch directory. Do not forward arbitrary
/// API keys inherited from a shell, app server or another provider.
pub fn command(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .env(
            "PATH",
            env::join_paths(directories()).unwrap_or_else(|_| OsString::from("/usr/bin:/bin")),
        )
        .kill_on_drop(true);
    for key in [
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "SystemRoot",
        "TEMP",
        "TMP",
        "LANG",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "LC_ALL",
        "TERM",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd
}
fn builtin(name: &str) -> bool {
    AGENTS.iter().any(|(id, ..)| *id == name)
}
pub fn list(db: &Store) -> Result<Vec<Value>> {
    let saved = db.setting("providers")?;
    let mut items = vec![];
    for (id, label, login) in AGENTS {
        let prefs = &saved[id];
        let path = prefs["command"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| find(id));
        let available = prefs["disabled"] != true && path.as_ref().is_some_and(|p| executable(p));
        items.push(json!({"id":id,"label":label,"kind":"cli","disabled":prefs["disabled"]==true,"login":login,"available":available,"command":path,"model":prefs["model"].as_str().unwrap_or("")}));
    }
    if let Some(profiles) = saved.as_object() {
        items.extend(profiles.iter().filter(|(k, _)| !builtin(k)).map(|(_, v)| {
            let mut item = v.clone();
            if item["protocol"].is_null() {
                item["protocol"] = json!("chat")
            }
            item
        }));
    }
    Ok(items)
}
pub fn get(db: &Store, id: &str) -> Result<Value> {
    list(db)?
        .into_iter()
        .find(|item| item["id"] == id)
        .context("Unknown provider. Open Settings to configure it.")
}
pub fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(180))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}
async fn check(profile: &Value) -> Result<Value> {
    let id = required(profile, "id")?;
    if !builtin(id) {
        return http::models(profile)
            .await
            .map(|v| json!({"connected":true,"models":v}));
    }
    let exe = Path::new(
        required(profile, "command").context("Install the provider CLI or set its path")?,
    );
    if id == "codex" {
        return timeout(Duration::from_secs(25), harness::account_status(profile))
            .await
            .context("Account check timed out")?;
    }
    let args: &[&str] = match id {
        "claude" => &["auth", "status", "--json"],
        _ => &["auth", "list", "--standalone", "--format", "json"],
    };
    let result = timeout(Duration::from_secs(25), command(exe).args(args).output())
        .await
        .context("Login check timed out")??;
    let stdout = String::from_utf8_lossy(&result.stdout);
    let status: Value = serde_json::from_str(&stdout).unwrap_or(Value::Null);
    let mut connected = result.status.success();
    let description = match id {
        "claude" => {
            connected = status["loggedIn"] == true && status["authMethod"] == "claude.ai";
            if connected {
                "Claude account"
            } else {
                "Use claude auth login with your Claude plan"
            }
        }
        _ => {
            connected &= status.as_array().is_some_and(|list| {
                list.iter().any(|item| {
                    item["connections"]
                        .as_array()
                        .is_some_and(|c| !c.is_empty())
                })
            });
            if connected {
                "OpenCode connection configured"
            } else {
                "Run opencode auth login to connect a provider"
            }
        }
    };
    let identity = if id == "claude" {
        json!([status["email"], status["orgId"], status["authMethod"]])
    } else {
        json!(
            status
                .as_array()
                .into_iter()
                .flatten()
                .map(|x| json!([
                    x["id"],
                    x["active"],
                    x["connections"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|c| json!([c["id"], c["active"], c["label"], c["method"]]))
                        .collect::<Vec<_>>()
                ]))
                .collect::<Vec<_>>()
        )
    };
    Ok(
        json!({"connected":connected,"description":description,"identity":crate::store::hash(identity.to_string().as_bytes())}),
    )
}

pub async fn manage(db: &Store, op: &str, p: &Value) -> Result<Value> {
    match op {
        "providerCatalog" => {
            let params = p.clone();
            return tokio::task::spawn_blocking(move || catalog::search(&params)).await?;
        }
        "refreshCatalog" => return catalog::refresh().await,
        "providerChoices" => {
            return Ok(
                json!({"defaultProvider":db.setting("defaultProvider")?,"providers":list(db)?.into_iter().map(|v|json!({"id":v["id"],"label":v["label"],"model":v["model"],"available":v["available"]})).collect::<Vec<_>>()}),
            );
        }
        "settings" | "providers" => {
            let mut result = json!({
                "providers": list(db)?,
                "defaultProvider": db.setting("defaultProvider")?
            });
            if op == "settings" {
                result["servers"] = db.setting("servers")?;
                result["commands"] = db.setting("commands")?;
                result["templates"] = crate::templates::all(db)?;
                result["workspaceFeatures"] = db.setting("workspaceFeatures")?;
                result["copyOnAdd"] = json!(db.setting("copyOnAdd")? == true);
                result["versionHistoryLimit"] = json!(crate::versions::limit(&*db.db()?)?);
                result["ocrLanguages"] = json!(crate::pdf::packs::default_languages(db)?);
            }
            return Ok(result);
        }
        "servers" | "commands" => return db.setting(op),
        "providerModels" if p["url"].is_string() => {
            // Discover models before saving a connection. A saved token is
            // available only to the unchanged profile and exact destination.
            let url = mcp::validate_url(required(p, "url")?)?.to_string();
            let url = url.trim_end_matches('/');
            let mut profile = json!({"url":url,"protocol":p["protocol"]});
            if p["useSavedKey"] == true {
                let saved = get(db, required(p, "id")?)?;
                ensure!(
                    saved["kind"] == "endpoint" && saved["url"] == url,
                    "Re-enter or remove the API key when changing endpoints"
                );
                if p["protocol"].is_string() {
                    ensure!(
                        p["protocol"] == saved["protocol"],
                        "Re-enter the key to test a different protocol"
                    );
                }
                profile = saved;
            }
            return http::list_models(&profile, p["apiKey"].as_str()).await;
        }
        "serverToken" => {
            let servers = db.setting("servers")?;
            mcp::save_settings(db, &servers, p)?;
            return Ok(json!(true));
        }
        "setSettings" => {
            let key = required(p, "name")?;
            if key == "versionHistoryLimit" {
                return crate::versions::set_limit(&*db.db()?, p);
            }
            if key == "copyOnAdd" {
                ensure!(
                    p["value"].is_boolean(),
                    "Choose whether to copy files on add"
                );
                db.set(key, &p["value"])?;
                return Ok(p["value"].clone());
            }
            if key == "workspaceFeatures" {
                let value = &p["value"];
                let switches = &value["tools"];
                let keys = ["invoices", "register", "spreadsheets", "charts", "sql"];
                ensure!(
                    value["onboarded"] == true
                        && value.as_object().is_some_and(|obj| obj.len() == 3)
                        && matches!(
                            value["format"].as_str(),
                            Some(
                                "documents" | "invoices" | "analysis" | "coordination" | "general"
                            )
                        )
                        && switches
                            .as_object()
                            .is_some_and(|obj| obj.len() == keys.len())
                        && keys.iter().all(|key| switches[*key].is_boolean()),
                    "Choose a work format and the tools to show"
                );
                ensure!(
                    switches["invoices"] != true || switches["register"] == true,
                    "The invoice starter needs register tools"
                );
                db.set(key, value)?;
                return Ok(value.clone());
            }
            if matches!(key, "templates" | "skills") {
                return crate::templates::save(db, p);
            }
            if key == "ocrLanguages" {
                if p["value"].is_null() {
                    db.set("ocrLanguages", &Value::Null)?;
                    return Ok(json!(crate::pdf::packs::default_languages(db)?));
                }
                let raw = p["value"]
                    .as_str()
                    .context("Choose comma-separated OCR language codes")?;
                let resolved = crate::pdf::packs::validate_codes(db.home(), raw)?;
                db.set("ocrLanguages", &json!(resolved.comma))?;
                return Ok(json!(resolved.comma));
            }
            ensure!(
                matches!(key, "servers" | "commands"),
                "Unsupported preference"
            );
            let items = p["value"].as_array().context("Expected a JSON list")?;
            let mut names = std::collections::HashSet::new();
            for entry in items {
                let name = required(entry, "name")?;
                ensure!(names.insert(name), "Use unique names");
                match key {
                    "servers" => mcp::validate_server(entry)?,
                    "commands" => {
                        ensure!(
                            executable(Path::new(required(entry, "command")?)),
                            "Choose an absolute executable path"
                        );
                        mcp::args(entry)?;
                    }
                    _ => unreachable!(),
                }
            }
            if key == "servers" {
                mcp::save_settings(db, &p["value"], p)?;
            } else {
                db.set(key, &p["value"])?;
            }
            return Ok(json!(true));
        }
        _ => (),
    }
    let id = required(p, "id")?;
    ensure!(
        id.len() <= 64
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
        "Use letters, digits, – or _ for provider IDs"
    );
    let mut saved = db.setting("providers")?;
    if !saved.is_object() {
        saved = json!({});
    }
    match op {
        "providerLogin" | "providerDisconnect" | "providerReconnect" => {
            ensure!(builtin(id), "Choose an installed CLI");
            let profile = get(db, id)?;
            if op == "providerLogin" {
                let exe = Path::new(
                    required(&profile, "command")
                        .context("Install this client or set its executable path")?,
                );
                ensure!(executable(exe), "Select an executable file");
                if id == "codex" {
                    timeout(Duration::from_secs(30), harness::login(&profile))
                        .await
                        .context("Sign-in timed out")??;
                } else {
                    #[cfg(not(target_os = "macos"))]
                    bail!(
                        "Run the displayed sign-in command in a terminal, then check the connection again."
                    );
                    #[cfg(target_os = "macos")]
                    {
                        // Never pipe passwords or browser codes through the renderer.
                        let script = r#"on run argv
set loginCommand to "cd / && " & quoted form of (item 1 of argv) & " auth login"
tell application "Terminal"
activate
do script loginCommand
end tell
end run"#;
                        let result = Command::new("/usr/bin/osascript")
                            .args(["-e", script, "--"])
                            .arg(exe)
                            .output()
                            .await?;
                        ensure!(
                            result.status.success(),
                            "Could not open Terminal. Run the displayed sign-in command and check again."
                        );
                    }
                }
            }
            // A browser or terminal launch can outlive another settings update.
            let current = db.setting("providers")?;
            if current.is_object() {
                saved = current;
            }
            saved[id]["disabled"] = json!(op == "providerDisconnect");
            db.set("providers", &saved)?;
            if op == "providerDisconnect" && db.setting("defaultProvider")? == id {
                db.set("defaultProvider", &Value::Null)?;
            }
            get(db, id)
        }
        "providerSet" => {
            let model = p["model"]
                .as_str()
                .or_else(|| saved[id]["model"].as_str())
                .unwrap_or_default()
                .trim();
            if builtin(id) {
                ensure!(
                    p["preset"].is_null()
                        && p["url"].is_null()
                        && p["protocol"].is_null()
                        && p["apiKey"].is_null(),
                    "This ID is reserved for an installed CLI. Choose a different connection ID."
                );
                let path = p["command"].as_str().filter(|s| !s.is_empty());
                if let Some(exe) = path {
                    ensure!(executable(Path::new(exe)), "Select an executable file")
                }
                let disabled = saved[id]["disabled"] == true;
                ensure!(
                    !disabled || p["default"] != true,
                    "Reconnect this provider first"
                );
                saved[id] = json!({"command":path,"model":model,"disabled":disabled});
            } else {
                let preset = p["preset"]
                    .as_str()
                    .map(catalog::preset)
                    .transpose()?
                    .unwrap_or_default();
                let fallback = if preset.is_object() {
                    &preset
                } else {
                    &saved[id]
                };
                let destination = p["url"]
                    .as_str()
                    .or_else(|| fallback["url"].as_str())
                    .context("Supply a base URL or preset")?;
                let url = mcp::validate_url(destination)?.to_string();
                let url = url.trim_end_matches('/');
                let label = p["label"]
                    .as_str()
                    .filter(|l| !l.is_empty())
                    .or_else(|| fallback["label"].as_str())
                    .unwrap_or(id);
                let protocol = p["protocol"]
                    .as_str()
                    .or_else(|| fallback["protocol"].as_str())
                    .unwrap_or("chat");
                let mut has_key = saved[id]["keySet"] == true;
                let mut next = json!({"id":id,"label":label,"kind":"endpoint","url":url,"model":model,"available":true,"protocol":protocol});
                http::Protocol::read(&next)?;
                if preset["url"] == url && preset["protocol"] == protocol {
                    next["preset"] = preset["id"].clone()
                } else if saved[id]["url"] == url && saved[id]["protocol"] == protocol {
                    next["preset"] = saved[id]["preset"].clone()
                }
                if let Some(key) = p["apiKey"].as_str() {
                    if !key.is_empty() {
                        credentials::store(&next, key)?;
                    }
                    if has_key && (key.is_empty() || saved[id]["url"] != url) {
                        credentials::store(&saved[id], "")?;
                    }
                    has_key = !key.is_empty();
                } else if has_key
                    && (saved[id]["url"] != url
                        || http::Protocol::read(&saved[id])? != http::Protocol::read(&next)?)
                {
                    bail!("Re-enter or remove the API key when changing endpoints or protocols")
                }
                next["credentialVersion"] = if p["apiKey"].is_string() {
                    json!(crate::store::uid())
                } else {
                    saved[id]["credentialVersion"].clone()
                };
                next["keySet"] = json!(has_key);
                saved[id] = next;
            }
            db.set("providers", &saved)?;
            if p["default"] == true {
                db.set("defaultProvider", &json!(id))?;
            }
            get(db, id)
        }
        "providerRemove" => {
            if saved[id]["keySet"] == true {
                credentials::store(&saved[id], "")?
            }
            saved.as_object_mut().unwrap().remove(id);
            db.set("providers", &saved)?;
            if db.setting("defaultProvider")? == id {
                db.set("defaultProvider", &Value::Null)?;
            }
            Ok(json!(true))
        }
        "providerDefault" => {
            ensure!(
                get(db, id)?["disabled"] != true,
                "Reconnect this provider first"
            );
            db.set("defaultProvider", &json!(id))?;
            Ok(json!(true))
        }
        "providerCheck" => {
            let profile = get(db, id)?;
            ensure!(profile["disabled"] != true, "Reconnect this provider first");
            check(&profile).await
        }
        "providerModels" => {
            let profile = get(db, id)?;
            ensure!(profile["disabled"] != true, "Reconnect this provider first");
            if !builtin(id) {
                return http::models(&profile).await;
            }
            if id == "opencode" {
                return harness::opencode_models(&profile).await;
            }
            if id == "codex" {
                return harness::codex_models(&profile).await;
            }
            Ok(json!(["sonnet", "opus", "haiku"]))
        }
        _ => bail!("Unknown provider operation"),
    }
}

/// Capture the exact connection and selected model before a job can wait for
/// approval. Display labels and credential material never enter the binding.
pub fn bind(db: &Store, request: &mut Value) -> Result<()> {
    let profile = get(db, required(request, "provider")?)?;
    if request["model"]
        .as_str()
        .is_none_or(|m| m.trim().is_empty())
    {
        request["model"] = profile["model"].clone();
    }
    let fingerprint = binding(&profile, request);
    if !request["providerBinding"].is_null() {
        ensure!(
            request["providerBinding"] == fingerprint,
            "Provider connection changed. Start a new request to use it."
        );
    }
    request["providerBinding"] = json!(fingerprint);
    Ok(())
}
fn binding(profile: &Value, request: &Value) -> String {
    let fields = json!([
        profile["id"],
        profile["kind"],
        profile["url"],
        profile["protocol"],
        profile["command"],
        profile["credentialVersion"],
        profile["disabled"],
        request["model"]
    ]);
    crate::store::hash(fields.to_string().as_bytes())
}
pub async fn bind_account(db: &Store, p: &mut Value) -> Result<()> {
    let profile = get(db, required(p, "provider")?)?;
    if profile["kind"] == "cli" {
        ensure!(
            profile["available"] == true,
            "Install or reconnect the selected CLI in Settings"
        );
        let status = check(&profile).await?;
        ensure!(
            status["connected"] == true || profile["id"] == "opencode",
            "{}",
            status["description"]
        );
        ensure!(
            p["identity"].is_null() || p["identity"] == status["identity"],
            "Account changed. Start a new request."
        );
        p["identity"] = status["identity"].clone();
    }
    Ok(())
}
pub struct Provider {
    profile: Value,
    model: String,
}
impl Provider {
    pub async fn for_job(job: &Job) -> Result<Self> {
        let profile = get(job.db(), required(&job.request, "provider")?)?;
        ensure!(
            job.request["providerBinding"] == binding(&profile, &job.request),
            "Provider connection changed. Start a new request to use it."
        );
        let model = job.request["model"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        if profile["kind"] == "cli" {
            ensure!(
                profile["available"] == true,
                "{} is unavailable. Install it or set its path.",
                profile["label"]
            );
        } else {
            ensure!(!model.is_empty(), "Choose a model for this endpoint")
        }
        job.event(json!({"type":"provider","provider":profile["id"],"model":model,"endpoint":profile["url"]}))?;
        Ok(Self { profile, model })
    }
    pub async fn generate(&self, job: &Job, prompt: &str, stream: bool) -> Result<String> {
        let session = job.db().session(&job.request)?;
        crate::workspace::infer(
            &BoundModel {
                job,
                provider: self,
            },
            &session,
            prompt,
            stream,
        )
        .await
    }
}

struct BoundModel<'a> {
    job: &'a Job,
    provider: &'a Provider,
}
impl crate::workspace::Authorization for BoundModel<'_> {
    fn authorize(&self, session: &crate::workspace::Session) -> Result<()> {
        self.job
            .db()
            .authorize_request(&self.job.request, session)?;
        crate::sharing::recheck(self.job)
    }
}
impl crate::workspace::ModelService for BoundModel<'_> {
    async fn generate(
        &self,
        _session: &crate::workspace::Session,
        prompt: &str,
        stream: bool,
    ) -> Result<String> {
        let job = self.job;
        let provider = self.provider;
        let profile = get(job.db(), required(&job.request, "provider")?)?;
        ensure!(
            job.request["providerBinding"] == binding(&profile, &job.request),
            "Provider changed. Start a new request."
        );
        timeout(Duration::from_secs(210), async {
            if provider.profile["kind"] == "endpoint" {
                http::generate(job, &provider.profile, &provider.model, prompt, stream).await
            } else {
                // Codex verifies its account on the same app-server session as the turn.
                // Other CLI invocations start a fresh process for each turn or batch row.
                if provider.profile["id"] != "codex" {
                    let status = check(&profile).await?;
                    ensure!(
                        job.request["identity"] == status["identity"]
                            && (status["connected"] == true || profile["id"] == "opencode"),
                        "Account changed. Start a new request."
                    );
                    crate::sharing::recheck(job)?;
                }
                harness::generate(job, &provider.profile, &provider.model, prompt, stream).await
            }
        })
        .await
        .context("Provider timed out. Check the provider and retry.")?
    }
}
