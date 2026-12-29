//! Four wire protocols share credentials, cancellation, response limits and events.
use super::{client, required};
use crate::{credentials, jobs::Job};
use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use reqwest::{RequestBuilder, Response, header::HeaderValue};
use serde_json::{Value, json};
use std::time::Duration;

fn is_opencode(p: &Value) -> bool {
    matches!(
        p["url"].as_str(),
        Some(
            "https://opencode.ai/inference/openai/v1"
                | "https://opencode.ai/inference/go/openai/v1"
        )
    )
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Chat,
    Responses,
    Anthropic,
    Gemini,
}
impl Protocol {
    pub fn read(profile: &Value) -> Result<Self> {
        Ok(match profile["protocol"].as_str().unwrap_or("chat") {
            "chat" => Self::Chat,
            "responses" => Self::Responses,
            "anthropic" => Self::Anthropic,
            "gemini" => Self::Gemini,
            _ => bail!("Choose chat, responses, anthropic or gemini"),
        })
    }
    fn endpoint(self, profile: &Value, path: &str, key: Option<&str>) -> Result<RequestBuilder> {
        let url = format!(
            "{}/{}",
            required(profile, "url")?.trim_end_matches('/'),
            path
        );
        let url = if path == "models" && is_opencode(profile) {
            url.replace("/openai/v1/models", "/v1/models")
        } else {
            url
        };
        let mut req = if path == "models" {
            client()?.get(url)
        } else {
            client()?.post(url)
        };
        let token = match key {
            Some("") => None,
            Some(k) => Some(k.to_string()),
            None => credentials::read(profile)?,
        };
        if self == Self::Anthropic {
            req = req.header("anthropic-version", "2023-06-01");
        }
        if let Some(token) = token {
            let mut secret = HeaderValue::from_str(&token).context("Invalid API key")?;
            secret.set_sensitive(true);
            req = match self {
                Self::Anthropic => req.header("x-api-key", secret),
                Self::Gemini => req.header("x-goog-api-key", secret),
                _ => req.bearer_auth(token),
            };
        }
        Ok(req)
    }
    fn body(self, model: &str, prompt: &str, stream: bool) -> Result<(String, Value)> {
        ensure!(
            !model.is_empty() && model.len() <= 1024 && !model.chars().any(char::is_control),
            "Invalid model ID"
        );
        let messages = json!([{"role":"user","content":prompt}]);
        Ok(match self {
            Self::Chat => (
                "chat/completions".into(),
                json!({"model":model,"stream":stream,"messages":messages}),
            ),
            Self::Responses => (
                "responses".into(),
                json!({"model":model,"stream":stream,"input":prompt,"store":false}),
            ),
            Self::Anthropic => (
                "messages".into(),
                json!({"model":model,"stream":stream,"messages":messages,"max_tokens":8192}),
            ),
            Self::Gemini => {
                let id = model.strip_prefix("models/").unwrap_or(model);
                ensure!(
                    !id.is_empty()
                        && id != "."
                        && id != ".."
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)),
                    "Invalid Gemini model ID"
                );
                let method = if stream {
                    "streamGenerateContent?alt=sse"
                } else {
                    "generateContent"
                };
                (
                    format!("models/{id}:{method}"),
                    json!({"contents":[{"role":"user","parts":[{"text":prompt}]}]}),
                )
            }
        })
    }
}
async fn send(req: RequestBuilder) -> Result<Response> {
    let r = req.send().await.context("Could not reach the provider")?;
    match r.status().as_u16() {
        200..=299 => Ok(r),
        401 | 403 => bail!(
            "Provider authentication failed ({}). Check your API key and model access.",
            r.status()
        ),
        429 => bail!("Provider rate or quota limit reached (429). Check usage or retry later."),
        404 => bail!(
            "Provider endpoint or model not found (404). Check the base URL, protocol and model ID."
        ),
        _ => bail!(
            "Provider request failed ({}). Check the selected protocol and model.",
            r.status()
        ),
    }
}
pub async fn models(profile: &Value) -> Result<Value> {
    list_models(profile, None).await
}
pub async fn list_models(profile: &Value, key: Option<&str>) -> Result<Value> {
    let protocol = Protocol::read(profile)?;
    let mut result = Vec::new();
    let mut page = None;
    for _ in 0..20 {
        let mut req = protocol
            .endpoint(profile, "models", key)?
            .timeout(Duration::from_secs(20));
        if protocol == Protocol::Gemini {
            req = req.query(&[("pageSize", "1000")])
        }
        if let Some(ref cursor) = page {
            req = req.query(&[(
                if protocol == Protocol::Gemini {
                    "pageToken"
                } else {
                    "after_id"
                },
                cursor,
            )])
        }
        let mut response = send(req).await?;
        let mut data = vec![];
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                data.len() + chunk.len() <= 16 * 1024 * 1024,
                "Model list exceeds 16 MiB"
            );
            data.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&data)?;
        let gemini = protocol == Protocol::Gemini;
        let list = value[if gemini { "models" } else { "data" }]
            .as_array()
            .context("This endpoint does not provide a model list. Enter a model ID manually.")?;
        for item in list {
            if gemini
                && item["supportedGenerationMethods"]
                    .as_array()
                    .is_some_and(|a| !a.iter().any(|v| v == "generateContent"))
            {
                continue;
            }
            if let Some(id) = item[if gemini { "name" } else { "id" }]
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 1024)
            {
                result.push(
                    if gemini {
                        id.trim_start_matches("models/")
                    } else {
                        id
                    }
                    .to_owned(),
                );
            }
        }
        let next = match protocol {
            Protocol::Gemini => value["nextPageToken"].as_str(),
            Protocol::Anthropic if value["has_more"] == true => value["last_id"].as_str(),
            _ => None,
        };
        let Some(next) = next.filter(|id| !id.is_empty() && Some(*id) != page.as_deref()) else {
            break;
        };
        page = Some(next.to_string());
    }
    let mut seen = std::collections::HashSet::new();
    result.retain(|id| {
        !id.trim().is_empty() && !id.chars().any(char::is_control) && seen.insert(id.clone())
    });
    Ok(json!(result))
}

#[derive(Default)]
struct Output {
    text: String,
    finished: bool,
}
impl Output {
    fn event(&mut self, protocol: Protocol, value: &Value, job: &Job, stream: bool) -> Result<()> {
        let kind = value["type"].as_str().unwrap_or_default();
        ensure!(
            value["error"].is_null() && !matches!(kind, "error" | "response.failed"),
            "Provider returned an error. Check the model, account and limits."
        );
        let mut text = String::new();
        let mut usage = &value["usage"];
        match protocol {
            Protocol::Chat => {
                let c = &value["choices"][0];
                if let Some(reason) = c["finish_reason"].as_str() {
                    ensure!(
                        reason == "stop" || reason == "end_turn",
                        "Provider stopped before completing the answer ({reason})"
                    );
                    self.finished = true;
                }
                if let Some(part) = c["delta"]["content"]
                    .as_str()
                    .or_else(|| c["message"]["content"].as_str())
                {
                    text.push_str(part)
                }
            }
            Protocol::Responses => {
                if kind == "response.output_text.delta" {
                    text.push_str(required(value, "delta")?);
                }
                ensure!(
                    kind != "response.incomplete"
                        && value["status"] != "incomplete"
                        && value["status"] != "failed",
                    "Model returned an incomplete answer"
                );
                let response = if kind == "response.completed" {
                    self.finished = true;
                    usage = &value["response"]["usage"];
                    &value["response"]
                } else {
                    value
                };
                if self.text.is_empty()
                    && let Some(items) = response["output"].as_array()
                {
                    for item in items {
                        for part in item["content"].as_array().into_iter().flatten() {
                            if part["type"] == "output_text" {
                                text.push_str(part["text"].as_str().unwrap_or(""))
                            }
                        }
                    }
                }
            }
            Protocol::Anthropic => {
                let reason = value["stop_reason"]
                    .as_str()
                    .or_else(|| value["delta"]["stop_reason"].as_str());
                ensure!(
                    reason.is_none_or(|r| matches!(r, "end_turn" | "stop_sequence")),
                    "Anthropic stopped before completing the answer"
                );
                if kind == "message_stop" {
                    self.finished = true
                }
                if kind == "message_start" {
                    usage = &value["message"]["usage"]
                }
                if kind == "content_block_delta" && value["delta"]["type"] == "text_delta" {
                    text.push_str(value["delta"]["text"].as_str().unwrap_or(""))
                }
                for block in value["content"].as_array().into_iter().flatten() {
                    if block["type"] == "text" {
                        text.push_str(block["text"].as_str().unwrap_or(""))
                    }
                }
            }
            Protocol::Gemini => {
                let candidate = &value["candidates"][0];
                ensure!(
                    value["promptFeedback"]["blockReason"].is_null(),
                    "Gemini declined the request"
                );
                if let Some(reason) = candidate["finishReason"].as_str() {
                    ensure!(
                        reason == "STOP",
                        "Gemini stopped before completing the answer ({reason})"
                    );
                    self.finished = true;
                }
                usage = &value["usageMetadata"];
                for part in candidate["content"]["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if part["thought"] != true {
                        text.push_str(part["text"].as_str().unwrap_or(""))
                    }
                }
            }
        }
        if stream && !text.is_empty() {
            job.chunk(&text)?;
        }
        self.text.push_str(&text);
        if usage.is_object() {
            job.event(json!({"type":"usage","usage":usage}))?;
        }
        Ok(())
    }
    fn packet(
        &mut self,
        protocol: Protocol,
        lines: &mut Vec<String>,
        job: &Job,
        stream: bool,
    ) -> Result<bool> {
        let data = lines.join("\n");
        lines.clear();
        let data = data.trim();
        if data == "[DONE]" && protocol == Protocol::Chat {
            self.finished = true;
            return Ok(true);
        }
        if !data.is_empty() {
            self.event(
                protocol,
                &serde_json::from_str(data).context("Invalid provider event")?,
                job,
                stream,
            )?
        }
        Ok(false)
    }
}
pub async fn generate(
    job: &Job,
    profile: &Value,
    model: &str,
    prompt: &str,
    stream: bool,
) -> Result<String> {
    let protocol = Protocol::read(profile)?;
    let (path, body) = protocol.body(model, prompt, stream)?;
    let mut request = protocol.endpoint(profile, &path, None)?.json(&body);
    if is_opencode(profile) {
        let session = crate::store::hash(required(&job.request, "thread")?.as_bytes());
        request = request.header("x-opencode-session", format!("ses_{}", &session[..32]));
    }
    let response = send(request).await?;
    let sse = response
        .headers()
        .get("content-type")
        .and_then(|s| s.to_str().ok())
        .is_some_and(|s| s.contains("text/event-stream"));
    let mut reader = response.bytes_stream();
    let mut pending = Vec::new();
    let mut length = 0;
    let mut output = Output::default();
    let mut lines = Vec::new();
    'response: while let Some(chunk) = reader.next().await {
        let bytes = chunk.context("Provider stream interrupted. Retry the request.")?;
        length += bytes.len();
        ensure!(length <= 8 * 1024 * 1024, "Provider response exceeds 8 MiB");
        pending.extend_from_slice(&bytes);
        if !sse {
            continue;
        }
        let mut start = 0;
        for (i, &byte) in pending.iter().enumerate() {
            if byte != b'\n' {
                continue;
            }
            let line = std::str::from_utf8(&pending[start..i])?.trim_end_matches('\r');
            start = i + 1;
            if line.is_empty() {
                if output.packet(protocol, &mut lines, job, stream)? {
                    break 'response;
                }
            } else if let Some(data) = line.strip_prefix("data:") {
                lines.push(data.trim_start().to_owned());
            }
        }
        pending.drain(..start);
    }
    if !sse {
        output.event(
            protocol,
            &serde_json::from_slice(&pending).context("Invalid provider reply")?,
            job,
            stream,
        )?;
    } else if !output.finished {
        if let Some(line) = std::str::from_utf8(&pending)?.strip_prefix("data:") {
            lines.push(line.to_owned())
        }
        output.packet(protocol, &mut lines, job, stream)?;
        ensure!(
            output.finished,
            "Provider stream interrupted. Retry the request."
        );
    }
    ensure!(
        !output.text.trim().is_empty(),
        "The endpoint returned no message"
    );
    Ok(output.text)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opencode_models_and_inference_use_the_selected_plan() -> Result<()> {
        for (preset, prefix) in [
            ("opencode", "https://opencode.ai/inference"),
            ("opencode-go", "https://opencode.ai/inference/go"),
        ] {
            let p = super::super::catalog::preset(preset)?;
            let protocol = Protocol::read(&p)?;
            let models = protocol.endpoint(&p, "models", Some("test"))?.build()?;
            assert_eq!(models.url().as_str(), format!("{prefix}/v1/models"));
            let (path, body) = protocol.body("unit", "hello", true)?;
            let request = protocol.endpoint(&p, &path, Some("test"))?.build()?;
            assert_eq!(
                request.url().as_str(),
                format!("{prefix}/openai/v1/chat/completions")
            );
            assert_eq!(request.headers()["authorization"], "Bearer test");
            assert_eq!(body["messages"][0]["content"], "hello");
        }
        Ok(())
    }
    #[test]
    fn protocol_uses_only_its_own_key_header() {
        let profile = json!({"url":"https://provider.example/v1"});
        for (protocol, header, expected) in [
            (Protocol::Chat, "authorization", "Bearer token"),
            (Protocol::Responses, "authorization", "Bearer token"),
            (Protocol::Anthropic, "x-api-key", "token"),
            (Protocol::Gemini, "x-goog-api-key", "token"),
        ] {
            let req = protocol
                .endpoint(&profile, "models", Some("token"))
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(req.headers()[header], expected);
            assert!(req.headers()[header].is_sensitive());
            assert_eq!(req.url().as_str(), "https://provider.example/v1/models");
            for other in ["authorization", "x-api-key", "x-goog-api-key"] {
                assert_eq!(req.headers().contains_key(other), other == header);
            }
        }
    }
}
