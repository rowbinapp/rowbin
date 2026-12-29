//! Subscription adapters delegate authentication to unmodified provider CLIs.
//! They supply completions for the Rowbin tool loop and never receive a file path as cwd.
use super::{command, required};
use crate::jobs::Job;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout},
    time::timeout,
};

struct Harness {
    child: Child,
    input: Option<ChildStdin>,
    lines: Lines<BufReader<ChildStdout>>,
    _scratch: tempfile::TempDir,
    answer: String,
    final_text: Option<String>,
    finished: bool,
}
impl Harness {
    fn open(profile: &Value, model: &str) -> Result<Self> {
        let exe = Path::new(required(profile, "command")?);
        let scratch = tempfile::Builder::new()
            .prefix("rowbin-session")
            .tempdir()?;
        let mut cmd = command(exe);
        cmd.current_dir(scratch.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        match required(profile, "id")? {
            "codex" => {
                cmd.args([
                    "app-server",
                    "--stdio",
                    "--forced-login-method",
                    "chatgpt",
                    "-c",
                    "web_search=\"disabled\"",
                    "-c",
                    "mcp_servers={}",
                ]);
                for f in [
                    "hooks",
                    "shell_tool",
                    "unified_exec",
                    "apps",
                    "plugins",
                    "multi_agent",
                    "shell_snapshot",
                ] {
                    cmd.args(["--disable", f]);
                }
            }
            "claude" => {
                cmd.args([
                    "-p",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--include-partial-messages",
                    "--tools",
                    "",
                    "--strict-mcp-config",
                    "--setting-sources",
                    "",
                    "--permission-prompts",
                    "none",
                    "--disable-slash-commands",
                    "--no-session-persistence",
                ]);
                if !model.is_empty() {
                    cmd.args(["--model", model]);
                }
            }
            "opencode" => {
                let config = json!({"permissions":[{"action":"*","resource":"*","effect":"deny"}]});
                std::fs::write(scratch.path().join("opencode.json"), config.to_string())?;
                cmd.arg("acp");
            }
            _ => bail!("Unsupported CLI provider"),
        }
        let mut child = cmd.spawn().context("Could not start provider executable")?;
        let input = child.stdin.take();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Ok(Self {
            child,
            input,
            lines,
            _scratch: scratch,
            answer: String::new(),
            final_text: None,
            finished: false,
        })
    }
    async fn send(&mut self, value: Value) -> Result<()> {
        let input = self.input.as_mut().context("Provider session ended")?;
        let mut data = serde_json::to_vec(&value)?;
        data.push(b'\n');
        input.write_all(&data).await?;
        input.flush().await?;
        Ok(())
    }
    fn delta(&mut self, job: Option<&Job>, text: &Value) -> Result<()> {
        if let Some(s) = text.as_str() {
            ensure!(
                self.answer.len() + s.len() <= 4 * 1024 * 1024,
                "Provider output exceeds 4 MiB"
            );
            self.answer.push_str(s);
            if let Some(job) = job {
                job.chunk(s)?
            }
        }
        Ok(())
    }
    async fn message(&mut self, job: Option<&Job>) -> Result<Value> {
        let line=self.lines.next_line().await?.context("Provider exited before completing the request. Check sign-in, executable version, and model.")?;
        let v: Value =
            serde_json::from_str(&line).context("Provider returned an invalid JSON event")?;
        let p = &v["params"];
        let method = v["method"].as_str().unwrap_or("");
        if !v["id"].is_null() && !method.is_empty() {
            // No filesystem, terminal, or provider-owned tool approvals are delegated.
            let reply = if method == "session/request_permission" {
                json!({"jsonrpc":"2.0","id":v["id"],"result":{"outcome":{"outcome":"cancelled"}}})
            } else {
                json!({"jsonrpc":"2.0","id":v["id"],"error":{"code":-32601,"message":"Not granted by Rowbin"}})
            };
            self.send(reply).await?;
        }
        match method {
            "item/agentMessage/delta" => self.delta(job, &p["delta"])?,
            "item/completed" if p["item"]["type"] == "agentMessage" => {
                if let Some(text) = p["item"]["text"].as_str() {
                    self.final_text = Some(text.to_string());
                }
            }
            "turn/completed" => {
                ensure!(
                    p["turn"]["status"] == "completed",
                    "{}",
                    p["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex stopped without a complete answer")
                );
                self.finished = true;
            }
            "session/update" if p["update"]["sessionUpdate"] == "agent_message_chunk" => {
                self.delta(job, &p["update"]["content"]["text"])?;
            }
            _ => (),
        }
        Ok(v)
    }
    async fn rpc(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
        job: Option<&Job>,
    ) -> Result<Value> {
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        loop {
            let v = self.message(job).await?;
            if v["id"] != id || !v["method"].is_null() {
                continue;
            }
            if let Some(error) = v["error"]["message"].as_str() {
                bail!("{method}: {error}")
            }
            return Ok(v["result"].clone());
        }
    }
    async fn initialize_codex(&mut self) -> Result<()> {
        self.rpc(1,"initialize",json!({"clientInfo":{"name":"rowbin","title":"Rowbin","version":env!("CARGO_PKG_VERSION")},"capabilities":{}}),None).await?;
        self.send(json!({"jsonrpc":"2.0","method":"initialized","params":{}}))
            .await
    }
    async fn account(&mut self) -> Result<Value> {
        let account = self
            .rpc(50, "account/read", json!({"refreshToken":false}), None)
            .await?;
        Ok(account["account"].clone())
    }
    async fn codex(&mut self, job: &Job, stream: bool, model: &str, prompt: &str) -> Result<()> {
        self.initialize_codex().await?;
        let account = self.account().await?;
        ensure!(
            account["type"] == "chatgpt" && job.request["identity"] == account_id(&account),
            "ChatGPT account changed. Start a new request."
        );
        let job = stream.then_some(job);
        // Explicitly disable configured MCP entries as well as the built-in execution tools.
        let config = self
            .rpc(2, "config/read", json!({"includeLayers":false}), None)
            .await?;
        let mut denied = json!({});
        if let Some(servers) = config["config"]["mcp_servers"].as_object() {
            for name in servers.keys() {
                denied[name] = json!({"enabled":false});
            }
        }
        let mut params = json!({"approvalPolicy":"never","sandbox":"read-only","ephemeral":true,"cwd":self._scratch.path(),
            "config":{"mcp_servers":denied,"web_search":"disabled"},
            "baseInstructions":"You are a data analyst in Rowbin. Answer only from the user-supplied prompt. Do not run any tools. Request actions using the Rowbin protocol provided in the prompt."});
        if !model.is_empty() {
            params["model"] = json!(model);
        }
        let thread = self.rpc(3, "thread/start", params, None).await?;
        let id = required(&thread["thread"], "id")?;
        self.rpc(
            4,
            "turn/start",
            json!({"threadId":id,"input":[{"type":"text","text":prompt,"text_elements":[]}]}),
            job,
        )
        .await?;
        while !self.finished {
            self.message(job).await?;
        }
        Ok(())
    }
    async fn initialize_opencode(&mut self) -> Result<Value> {
        self.rpc(1,"initialize",json!({"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"rowbin","version":env!("CARGO_PKG_VERSION")}}),None).await?;
        let session = self
            .rpc(
                2,
                "session/new",
                json!({"cwd":self._scratch.path(),"mcpServers":[]}),
                None,
            )
            .await?;
        Ok(session)
    }
    async fn opencode(&mut self, job: Option<&Job>, model: &str, prompt: &str) -> Result<()> {
        let session = self.initialize_opencode().await?;
        let id = required(&session, "sessionId")?;
        if !model.is_empty() {
            let option = model_option(&session)?;
            self.rpc(
                3,
                "session/set_config_option",
                json!({"sessionId":id,"configId":required(option, "id")?,"value":model}),
                None,
            )
            .await?;
        }
        let result = self
            .rpc(
                4,
                "session/prompt",
                json!({"sessionId":id,"prompt":[{"type":"text","text":prompt}]}),
                job,
            )
            .await?;
        ensure!(
            result["stopReason"] == "end_turn",
            "OpenCode stopped: {}",
            result["stopReason"]
        );
        Ok(())
    }
    async fn claude(&mut self, job: Option<&Job>, prompt: &str) -> Result<()> {
        let mut input = self.input.take().unwrap();
        input.write_all(prompt.as_bytes()).await?;
        drop(input);
        while let Some(line) = self.lines.next_line().await? {
            let v: Value = serde_json::from_str(&line)?;
            match v["type"].as_str() {
                Some("stream_event") => self.delta(job, &v["event"]["delta"]["text"])?,
                Some("result") => {
                    ensure!(
                        v["is_error"] != true,
                        "Claude Code: {}",
                        v["result"].as_str().unwrap_or("Request failed")
                    );
                    self.final_text = v["result"].as_str().map(String::from);
                    break;
                }
                _ => (),
            }
        }
        ensure!(
            self.child.wait().await?.success(),
            "Claude Code failed. Verify sign-in and model selection."
        );
        Ok(())
    }
}

pub async fn generate(
    job: &Job,
    profile: &Value,
    model: &str,
    prompt: &str,
    stream: bool,
) -> Result<String> {
    let mut session = Harness::open(profile, model)?;
    let output = stream.then_some(job);
    match required(profile, "id")? {
        "codex" => session.codex(job, stream, model, prompt).await?,
        "opencode" => session.opencode(output, model, prompt).await?,
        "claude" => session.claude(output, prompt).await?,
        _ => bail!("Unsupported CLI provider"),
    }
    let result = session.final_text.unwrap_or(session.answer);
    ensure!(
        !result.trim().is_empty(),
        "Provider returned an empty response"
    );
    Ok(result)
}
fn model_option(config: &Value) -> Result<&Value> {
    config["configOptions"].as_array()
        .and_then(|list| list.iter().find(|option| option["category"] == "model" || option["id"] == "model"))
        .context("OpenCode did not advertise a model selector. Check your sign-in or use its default model.")
}

fn option_values<'a>(option: &'a Value, items: &mut Vec<&'a str>) {
    for item in option["options"].as_array().into_iter().flatten() {
        if let Some(id) = item["value"].as_str().filter(|s| !s.is_empty()) {
            items.push(id);
        } else if item["options"].is_array() {
            option_values(item, items);
        }
    }
}

/// Use the ACP session's value IDs. OpenCode's terminal model listing can
/// use different display names and aliases than session/set_config_option.
pub async fn opencode_models(profile: &Value) -> Result<Value> {
    timeout(Duration::from_secs(30), async {
        let mut session = Harness::open(profile, "")?;
        let config = session.initialize_opencode().await?;
        let mut items = vec![];
        option_values(model_option(&config)?, &mut items);
        ensure!(
            !items.is_empty(),
            "OpenCode did not return a model list. Check your sign-in or enter an ID."
        );
        Ok(json!(items))
    })
    .await
    .context("OpenCode model discovery timed out")?
}

pub async fn codex_models(profile: &Value) -> Result<Value> {
    timeout(Duration::from_secs(30), async {
        let mut session = Harness::open(profile, "")?;
        session.initialize_codex().await?;
        let r = session
            .rpc(2, "model/list", json!({"limit":100}), None)
            .await?;
        let items: Vec<_> = r["data"]
            .as_array()
            .context("Missing Codex model list")?
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        Ok(json!(items))
    })
    .await
    .context("Model discovery timed out")?
}

fn account_id(account: &Value) -> String {
    crate::store::hash(
        json!([account["type"], account["email"], account["id"]])
            .to_string()
            .as_bytes(),
    )
}
pub async fn account_status(profile: &Value) -> Result<Value> {
    let mut session = Harness::open(profile, "")?;
    session.initialize_codex().await?;
    let account = session.account().await?;
    let connected = account["type"] == "chatgpt";
    Ok(
        json!({"connected":connected,"identity":account_id(&account),"description":if connected{"ChatGPT account"}else{"Sign in with ChatGPT"}}),
    )
}

pub async fn login(profile: &Value) -> Result<()> {
    let mut session = Harness::open(profile, "")?;
    session.initialize_codex().await?;
    let flow = session
        .rpc(2, "account/login/start", json!({"type":"chatgpt"}), None)
        .await?;
    let url = reqwest::Url::parse(required(&flow, "authUrl")?)?;
    ensure!(
        url.scheme() == "https"
            && matches!(
                url.host_str(),
                Some("auth.openai.com" | "auth0.openai.com" | "chatgpt.com")
            ),
        "Unexpected sign-in destination"
    );
    #[cfg(windows)]
    crate::windows::open_browser(url.as_str())?;
    #[cfg(unix)]
    ensure!(
        tokio::process::Command::new(if cfg!(target_os = "macos") {
            "/usr/bin/open"
        } else {
            "/usr/bin/xdg-open"
        })
        .arg(url.as_str())
        .status()
        .await?
        .success(),
        "Unable to open the browser"
    );
    // The official client owns the callback server and credentials.
    tokio::spawn(async move {
        let _ = timeout(Duration::from_secs(300), async {
            while let Ok(v) = session.message(None).await {
                if v["method"] == "account/login/completed"
                    && v["params"]["loginId"] == flow["loginId"]
                {
                    break;
                }
            }
        })
        .await;
    });
    Ok(())
}
