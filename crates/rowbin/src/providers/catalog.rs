//! models.dev is untrusted metadata. Never execute an adapter, fetch a URL, or
//! change a saved account as a consequence of reading or refreshing the catalog.
use super::{client, mcp, required};
use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    sync::{Arc, OnceLock, RwLock},
    time::Duration,
};

const SNAPSHOT: &[u8] = include_bytes!("../../catalog/2026-12-28.json.gz");
const LIMIT: usize = 24 * 1024 * 1024;
const PRESETS: &[(&str, &str, &str, &str)] = &[
    ("openai", "OpenAI", "responses", "https://api.openai.com/v1"),
    (
        "anthropic",
        "Anthropic",
        "anthropic",
        "https://api.anthropic.com/v1",
    ),
    (
        "google",
        "Google Gemini",
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta",
    ),
    (
        "opencode",
        "OpenCode · Pay as you go",
        "chat",
        "https://opencode.ai/inference/openai/v1",
    ),
    (
        "opencode-go",
        "OpenCode Go",
        "chat",
        "https://opencode.ai/inference/go/openai/v1",
    ),
    ("cerebras", "Cerebras", "chat", "https://api.cerebras.ai/v1"),
    (
        "cohere",
        "Cohere",
        "chat",
        "https://api.cohere.ai/compatibility/v1",
    ),
    (
        "perplexity-agent",
        "Perplexity",
        "responses",
        "https://api.perplexity.ai/v1",
    ),
    (
        "nvidia",
        "NVIDIA",
        "chat",
        "https://integrate.api.nvidia.com/v1",
    ),
    (
        "alibaba",
        "Alibaba Qwen",
        "chat",
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    ),
    ("minimax", "MiniMax", "chat", "https://api.minimax.io/v1"),
    (
        "siliconflow",
        "SiliconFlow",
        "chat",
        "https://api.siliconflow.com/v1",
    ),
    ("ollama", "Ollama", "chat", "http://127.0.0.1:11434/v1"),
    ("lmstudio", "LM Studio", "chat", "http://127.0.0.1:1234/v1"),
    ("vllm", "vLLM", "chat", "http://127.0.0.1:8000/v1"),
    (
        "openrouter",
        "OpenRouter",
        "chat",
        "https://openrouter.ai/api/v1",
    ),
    ("deepseek", "DeepSeek", "chat", "https://api.deepseek.com"),
    ("groq", "Groq", "chat", "https://api.groq.com/openai/v1"),
    ("xai", "xAI", "chat", "https://api.x.ai/v1"),
    ("mistral", "Mistral", "chat", "https://api.mistral.ai/v1"),
    (
        "togetherai",
        "Together AI",
        "chat",
        "https://api.together.ai/v1",
    ),
    (
        "fireworks-ai",
        "Fireworks AI",
        "chat",
        "https://api.fireworks.ai/inference/v1",
    ),
    ("zai", "Z.ai", "chat", "https://api.z.ai/api/paas/v4"),
    (
        "moonshotai",
        "Moonshot / Kimi",
        "chat",
        "https://api.moonshot.ai/v1",
    ),
];

#[derive(Serialize)]
pub struct Entry {
    pub id: String,
    pub label: String,
    pub protocol: &'static str,
    pub url: Option<String>,
    pub route: &'static str,
    models: Vec<Value>,
}
struct Registry {
    entries: Vec<Entry>,
    version: String,
}
fn clean(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
}
fn models(provider: &Value) -> Vec<Value> {
    let mut records = vec![];
    for (id, m) in provider["models"].as_object().into_iter().flatten() {
        if !clean(id) || !m.is_object() {
            continue;
        }
        let name = m["name"].as_str().filter(|s| clean(s)).unwrap_or(id);
        records.push(json!({
            "id":id,"name":name,
            "context":m["limit"]["context"].as_u64(), "output":m["limit"]["output"].as_u64(),
            "inputPrice":m["cost"]["input"].as_f64(), "outputPrice":m["cost"]["output"].as_f64(),
            "tools":m["tool_call"]==true, "reasoning":m["reasoning"]==true,
            "vision":m["modalities"]["input"].as_array().is_some_and(|items| items.iter().any(|i|i=="image")),
            "openWeights":m["open_weights"]==true
        }));
    }
    records
}
impl Registry {
    fn parse(data: &[u8], version: String) -> Result<Self> {
        ensure!(data.len() <= LIMIT, "Catalog too large");
        let mut raw: serde_json::Map<String, Value> = serde_json::from_slice(data)?;
        ensure!(
            (10..=2000).contains(&raw.len())
                && ["openai", "anthropic", "google"].iter().all(|k| raw
                    .get(*k)
                    .is_some_and(|p| p["models"].as_object().is_some_and(|a| !a.is_empty()))),
            "Incomplete provider catalog"
        );
        let mut entries = Vec::new();
        for &(id, label, protocol, url) in PRESETS {
            let local = url.starts_with("http:");
            let item = raw.remove(id).unwrap_or_default();
            entries.push(Entry {
                id: id.into(),
                label: label.into(),
                protocol,
                url: Some(url.into()),
                route: if local { "local" } else { "direct" },
                models: if local { vec![] } else { models(&item) },
            });
        }
        for (id, p) in raw {
            ensure!(
                p["id"] == id && clean(&id) && p["models"].is_object(),
                "Malformed catalog entry"
            );
            let label = required(&p, "name")?;
            ensure!(clean(label), "Invalid catalog name");
            let via_cli = matches!(
                id.as_str(),
                "github-copilot"
                    | "azure"
                    | "azure-cognitive-services"
                    | "google-vertex"
                    | "google-vertex-anthropic"
                    | "amazon-bedrock"
            );
            let url = p["api"]
                .as_str()
                .filter(|u| {
                    !via_cli
                        && p["npm"] == "@ai-sdk/openai-compatible"
                        && u.starts_with("https://")
                        && !u.contains(['{', '}', '$', '<', '>'])
                        && clean(u)
                })
                .and_then(|u| mcp::validate_url(u).ok())
                .map(|u| u.as_str().trim_end_matches('/').to_owned());
            let route = if via_cli {
                "opencode"
            } else if url.is_some() {
                "compatible"
            } else {
                "catalog"
            };
            entries.push(Entry {
                id,
                label: label.into(),
                protocol: "chat",
                url,
                route,
                models: models(&p),
            });
        }
        let count: usize = entries.iter().map(|e| e.models.len()).sum();
        ensure!(
            (100..=50000).contains(&count),
            "Unrecognizable model catalog"
        );
        entries[PRESETS.len()..].sort_by_key(|e| {
            (
                e.route != "opencode",
                e.route == "catalog",
                e.label.to_lowercase(),
            )
        });
        Ok(Self { entries, version })
    }
    fn bundled() -> Result<Self> {
        let mut data = Vec::new();
        GzDecoder::new(SNAPSHOT)
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut data)?;
        Self::parse(&data, "2026-12-28".into())
    }
    fn read_saved() -> Result<Self> {
        let path = rowbin_transport::home()?.join("models.dev.json");
        let file = std::fs::File::open(&path)?;
        let mut data = Vec::new();
        file.take(LIMIT as u64 + 1).read_to_end(&mut data)?;
        Self::parse(&data, format!("local-{}", &crate::store::hash(&data)[..10]))
    }
}
static CACHE: OnceLock<RwLock<Arc<Registry>>> = OnceLock::new();
fn registry() -> Result<Arc<Registry>> {
    let cache = CACHE.get_or_init(|| {
        RwLock::new(Arc::new(
            Registry::read_saved()
                .or_else(|_| Registry::bundled())
                .expect("verified packaged catalog"),
        ))
    });
    Ok(cache
        .read()
        .map_err(|_| anyhow::anyhow!("Catalog unavailable"))?
        .clone())
}

pub fn preset(id: &str) -> Result<Value> {
    let id = match id {
        "perplexity" => "perplexity-agent",
        "qwen" => "alibaba",
        "gemini" => "google",
        "together" => "togetherai",
        "fireworks" => "fireworks-ai",
        "kimi" | "moonshot" => "moonshotai",
        _ => id,
    };
    let current = registry()?;
    let entry = current
        .entries
        .iter()
        .find(|e| e.id == id)
        .context("Unknown provider preset")?;
    let url = entry
        .url
        .as_ref()
        .context("No direct endpoint. Use a model advertised by your OpenCode CLI instead.")?;
    Ok(
        json!({"id":entry.id,"label":entry.label,"protocol":entry.protocol,"url":url,"route":entry.route}),
    )
}
pub fn search(p: &Value) -> Result<Value> {
    let registry = registry()?;
    let search = p["search"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let provider = p["provider"].as_str();
    let mut matches = vec![];
    for e in &registry.entries {
        if provider.is_some_and(|id| id != e.id) {
            continue;
        }
        let all = search.is_empty()
            || e.id.to_lowercase().contains(&search)
            || e.label.to_lowercase().contains(&search);
        let models: Vec<_> = e
            .models
            .iter()
            .filter(|m| {
                all || ["id", "name"].iter().any(|k| {
                    m[*k]
                        .as_str()
                        .is_some_and(|s| s.to_lowercase().contains(&search))
                })
            })
            .collect();
        if !all && models.is_empty() {
            continue;
        }
        let mut item = json!({"id":e.id,"label":e.label,"route":e.route,"protocol":e.protocol,"url":e.url,"count":e.models.len()});
        if provider.is_some() || p["details"] == true || !all {
            item["models"] = json!(models);
        }
        matches.push(item);
    }
    Ok(json!({"source":"models.dev","version":registry.version,"providers":matches}))
}

pub async fn refresh() -> Result<Value> {
    let mut response = client()?
        .get("https://models.dev/api.json")
        .timeout(Duration::from_secs(45))
        .send()
        .await?
        .error_for_status()?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            data.len() + chunk.len() <= LIMIT,
            "Catalog exceeds size limit"
        );
        data.extend_from_slice(&chunk);
    }
    tokio::task::spawn_blocking(move || {
        let next = Registry::parse(&data, format!("local-{}", &crate::store::hash(&data)[..10]))?;
        let home = rowbin_transport::home()?;
        let mut temp = tempfile::NamedTempFile::new_in(&home)?;
        temp.write_all(&data)?;
        temp.as_file().sync_all()?;
        let cache = CACHE.get_or_init(|| {
            RwLock::new(Arc::new(
                Registry::bundled().expect("verified packaged catalog"),
            ))
        });
        let mut lock = cache
            .write()
            .map_err(|_| anyhow::anyhow!("Catalog unavailable"))?;
        temp.persist(home.join("models.dev.json"))?;
        *lock = Arc::new(next);
        Ok(json!({"version":lock.version,"count":lock.entries.len()}))
    })
    .await?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_and_routes() {
        let r = Registry::bundled().unwrap();
        assert!(r.entries.len() >= 330);
        for (id, _, _, url) in PRESETS {
            assert!(mcp::validate_url(url).is_ok());
            assert!(r.entries.iter().any(|e| e.id == *id));
        }
        assert!(
            r.entries
                .iter()
                .any(|e| e.id == "github-copilot" && e.url.is_none())
        );
        assert!(
            r.entries
                .iter()
                .any(|e| e.id == "openai" && e.models.iter().any(|m| m["context"].is_number()))
        );
        assert!(Registry::parse(b"{}", String::new()).is_err());
    }
}
