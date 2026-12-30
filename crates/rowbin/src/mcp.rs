//! MCP is a client of the same local service as the GUI. External callers can
//! use legacy restricted roots or revocable broker-managed per-client grants.
pub(crate) mod visual;
use crate::{
    builtin::Tool as Builtin,
    credentials, providers,
    sharing::files::scoped,
    store::{Store, required},
};
use anyhow::{Context, Result, bail, ensure};
use rmcp::{
    ErrorData, RoleClient, RoleServer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
        ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::{RequestContext, RunningService},
    transport::{
        self, StreamableHttpClientTransport, TokioChildProcess,
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use rowbin_transport::call;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone)]
struct Access {
    root: PathBuf,
    project: Option<String>,
    share: Option<String>,
}
pub(crate) fn tool(
    name: &'static str,
    desc: &'static str,
    properties: Value,
    required: &[&str],
) -> Tool {
    let schema = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
    Tool::new(name, desc, schema.as_object().unwrap().clone())
}

pub fn changes_schema() -> Value {
    json!({"type":"array","minItems":1,"maxItems":10000,"items":{"type":"object","required":["type"],"properties":{
        "type":{"type":"string","enum":["setCell","replaceText","replaceParagraph","appendText","addChart"]},
        "find":{"type":"string"},"value":{"type":"string"},"paragraph":{"type":"integer","minimum":1},
        "sheet":{"type":"string"},"cell":{"type":"string"},"range":{"type":"string"},"title":{"type":"string"},
        "chartType":{"type":"string","enum":["bar","column","line","pie"]}
    }}})
}
pub(crate) fn catalog() -> Vec<Tool> {
    let string = json!({"type":"string"});
    let num = json!({"type":"integer","minimum":0});
    let data = json!({"path":string,"sheet":string,"range":string,"languages":string,"offset":num,"limit":num,"search":string,
        "sort":string,"descending":{"type":"boolean"},"stats":string,"revision":string,"columnOffset":num});
    let extra = json!({"type":"array","maxItems":11,"items":{"type":"object","required":["path"],"additionalProperties":false,"properties":{"path":string,"sheet":string,"range":string,"languages":string,"revision":string}}});
    let job = json!({"id":string});
    let builtin = |t: Builtin, mut public: Value, required: &[&str]| {
        public
            .as_object_mut()
            .unwrap()
            .extend(t.properties().as_object().unwrap().clone());
        tool(t.name(), t.description(), public, required)
    };
    let mut tools = vec![
        tool(
            "rowbin_providers",
            "List configured provider IDs and models for Ask and Enrich. Does not contact providers.",
            json!({}),
            &[],
        ),
        tool(
            "rowbin_inspect",
            "Read a file. Large CSV/TSV and Parquet return engine=duckdb, readOnly, schema and paged rows. Use offset, limit, search, sort (column), descending, stats (column) and revision. For editable grids use A1:D12, or 3:8 for lines, paragraphs and PDF pages. Slow PDF OCR returns pdfPending and id. Poll rowbin_job.",
            data,
            &["path"],
        ),
        builtin(
            Builtin::Query,
            json!({"path":string,"sheet":string,"range":string,"languages":string,"limit":num,"revision":string,"engine":{"type":"string","enum":["auto","sqlite","duckdb"]},"additionalFiles":extra}),
            &["path", "sql"],
        ),
        tool(
            "rowbin_versions",
            "List saved versions for this editable document.",
            json!({"path":string}),
            &["path"],
        ),
        tool(
            "rowbin_dataset_calculation",
            "Count rows or sum a numeric column in a CSV, TSV or Parquet file. Use search to match a view and revision for stable paging.",
            json!({"path":string,"revision":string,"search":string,"sum":string,"limit":num,"offset":num,"section":string}),
            &["path"],
        ),
        tool(
            "rowbin_version_diff",
            "Compare two versions or omit to for the current working copy.",
            json!({"path":string,"from":string,"to":string,"offset":num,"limit":num}),
            &["path", "from"],
        ),
        tool(
            "rowbin_version_restore",
            "Request user approval to restore a version locally. Pass the current revision from inspect. Poll rowbin_job.",
            json!({"path":string,"version":string,"revision":string}),
            &["path", "version", "revision"],
        ),
        tool(
            "rowbin_replace_original",
            "Request approval to replace the original with a local working version. Pass its current revision. Poll rowbin_job.",
            json!({"path":string,"revision":string}),
            &["path", "revision"],
        ),
        tool(
            "rowbin_propose",
            "Propose reviewed edits against inspect's revision. setCell uses cell (A1) and value; replaceText uses unique find and value; replaceParagraph uses paragraph and value; appendText uses value for Markdown, text or new Word paragraphs; addChart uses range, title and chartType.",
            json!({"path":string,"revision":string,"changes":changes_schema()}),
            &["path", "revision", "changes"],
        ),
        tool(
            "rowbin_proposals",
            "List pending changes in this workspace.",
            json!({}),
            &[],
        ),
        tool(
            "rowbin_ocr",
            "Recognize PDF pages offline. Returns a job id. Optional page range 2:7 and comma-separated installed language codes such as eng or eng,deu (defaults to workspace OCR languages).",
            json!({"path":string,"range":string,"languages":string,"force":{"type":"boolean"}}),
            &["path"],
        ),
        tool(
            "rowbin_export",
            "Get a base64 working copy. PDF input starts a job for pdf (original), searchable-pdf, txt or md. Its result has data and nextOffset. Repeat with path, exportId and offset until nextOffset is null. No destination writes.",
            json!({"path":string,"format":{"type":"string","enum":["pdf","searchable-pdf","txt","md"]},"range":string,"languages":string,"exportId":string,"offset":num}),
            &["path"],
        ),
        tool(
            "rowbin_ask",
            "Request analysis with user approval. Returns a job ID.",
            json!({"path":string,"prompt":string,"sheet":string,"range":string,"languages":string,"provider":string,"model":string,"additionalFiles":extra}),
            &["path", "prompt"],
        ),
        builtin(
            Builtin::Enrich,
            json!({"path":string,"sheet":string,"range":string,"provider":string,"model":string}),
            &["path", "fields"],
        ),
        tool(
            "rowbin_job",
            "Read progress of a job submitted from this workspace.",
            json!({"id":string,"after":num}),
            &["id"],
        ),
        tool(
            "rowbin_cancel",
            "Cancel a job submitted from this workspace.",
            job,
            &["id"],
        ),
    ];
    tools.extend(crate::files::tools(true));
    tools
}
pub(crate) fn project_catalog() -> Vec<Tool> {
    let s = json!({"type":"string"});
    let n = json!({"type":"integer","minimum":0});
    let list = json!({"type":"array","items":s});
    let field = json!({"type":"object","required":["label","type"],"properties":{"id":s,"label":s,
        "type":{"type":"string","enum":["text","number","currency","date","checkbox","select"]},"options":list,"instruction":s}});
    let extraction = json!({"prompt":s,"provider":s,"model":s,"files":list,"view":s,"kind":s,"filter":s,"changedOnly":{"type":"boolean"},
        "fields":{"type":"array","items":{"oneOf":[s,field]},"minItems":1,"maxItems":20}});
    let view = json!({"type":"object","required":["name"],"properties":{"name":s,"sort":s,"desc":{"type":"boolean"},"group":s,"hidden":list,
        "filters":{"type":"array","items":{"type":"object","required":["field","op"],"properties":{"field":s,
            "op":{"type":"string","enum":["is","not","contains","empty","filled","gt","lt","gte","lte","unverified"]},"value":{}}}}}});
    let blocks = json!({"type":"array","minItems":1,"maxItems":25,"items":{"type":"object","required":["type"],"properties":{
        "type":{"type":"string","enum":["text","heading","todo","summary","document","record","view","chart"]},
        "text":s,"file":s,"view":s,"checked":{"type":"boolean"},"group":s,"value":s}}});
    vec![
        tool(
            "rowbin_project",
            "Describe this server's one authorized project, indexed counts by kind (Markdown md, plain text txt, CSV/TSV csv, Excel xlsx, Word docx, PDF pdf), field IDs, column labels and views.",
            json!({}),
            &[],
        ),
        tool(
            "rowbin_project_search",
            "Find indexed document passages or file names locally. Omit kind to search all file types. Returns evidence with the revision, file ID, sheet, part and source excerpt.",
            json!({"query":s,"file":s,"kind":s,"limit":n,"offset":n}),
            &["query"],
        ),
        tool(
            "rowbin_project_passage",
            "Open a specific current source passage by its file ID, revision, part and optional worksheet.",
            json!({"file":s,"revision":s,"sheet":s,"part":n}),
            &["file", "revision", "part"],
        ),
        tool(
            "rowbin_project_calculation",
            "Inspect the count of matching records or sum a numeric field by ID. Use view for a saved view, group and category for one group. Return reviewLink to the user.",
            json!({"view":s,"value":s,"filter":s,"kind":s,"group":s,"category":s,"offset":n,"limit":n,"section":s,"projectVersion":n,"epoch":n}),
            &[],
        ),
        tool(
            "rowbin_project_records",
            "Read the register with per-field evidence and review state. Only cell.value has been approved. Use a view ID or a file ID to narrow scope.",
            json!({"file":s,"view":s,"filter":s,"status":s,"kind":s,"review":{"type":"boolean"},"limit":n,"offset":n}),
            &[],
        ),
        tool(
            "rowbin_query",
            "Run one read-only SELECT on register table data. Columns are _row, _id (file ID), document, kind, status, and field labels. Only reviewed values and manual corrections are included.",
            json!({"sql":s,"view":s,"limit":n}),
            &["sql"],
        ),
        tool(
            "rowbin_extract",
            "Request a typed schema and evidence for up to 3 sample documents. Supply a prompt or fields. Optional files (IDs) or view. Requires user approval, returns a job, never applies a batch.",
            extraction.clone(),
            &[],
        ),
        tool(
            "rowbin_enrich",
            "Suggest register columns using approved record values and document excerpts. Supply fields or a prompt. Scope files by IDs from rowbin_query. Requires approval and a preview.",
            extraction,
            &[],
        ),
        tool(
            "rowbin_create_view",
            "Propose a named filtered or grouped view for local review. Use register field IDs.",
            json!({"view":view}),
            &["view"],
        ),
        tool(
            "rowbin_update_page",
            "Propose appending blocks to the project overview. Use file IDs and view IDs, or all for the register. A user must review and approve the change.",
            json!({"blocks":blocks}),
            &["blocks"],
        ),
        tool(
            "rowbin_job",
            "Read a job submitted through this project and root.",
            json!({"id":s,"after":n}),
            &["id"],
        ),
        tool(
            "rowbin_cancel",
            "Cancel a job submitted through this project and root.",
            json!({"id":s}),
            &["id"],
        ),
    ]
}
impl Access {
    fn tools(&self) -> Vec<Tool> {
        let mut tools = if self.project.is_some() {
            project_catalog()
        } else {
            catalog()
        };
        tools.extend(visual::tools());
        tools
    }
    async fn project_action(&self, project: &str, op: &str, mut p: Value) -> Result<Value> {
        p["origin"] = json!(self.root);
        p["project"] = json!(project);
        p["projectGrant"] = json!(project);
        match op {
            "job" | "cancel" => p["op"] = json!(op),
            "extract" | "enrich" => {
                p["op"] = json!("start");
                p["mode"] = json!(if op == "extract" {
                    "projectExtract"
                } else {
                    "projectEnrich"
                });
            }
            _ => {
                p["op"] = json!("project");
                p["action"] = json!(match op {
                    "project" => "scope",
                    "project_calculation" => "calculation",
                    "project_records" => "records",
                    "project_search" => "search",
                    "project_passage" => "passage",
                    "query" => "query",
                    "create_view" => "createView",
                    "update_page" => "updatePage",
                    _ => bail!("Unknown project tool"),
                });
            }
        }
        visual::call_linked(p).await
    }
    async fn invoke(&self, name: &str, p: Value) -> Result<Value> {
        if let Some(id) = &self.share {
            return call(json!({"op":"shareCall","id":id,"tool":name,"arguments":p})).await;
        }
        let desc = self
            .tools()
            .into_iter()
            .find(|t| t.name == name)
            .context("Unknown tool")?;
        let props = desc.input_schema["properties"].as_object().unwrap();
        ensure!(
            p.as_object()
                .context("Expected arguments")?
                .keys()
                .all(|k| props.contains_key(k)),
            "Unsupported argument"
        );
        let op = name.strip_prefix("rowbin_").context("Invalid tool name")?;
        if visual::supported(op) {
            return visual::call_linked(visual::request(
                &self.root,
                self.project.as_deref(),
                false,
                op,
                p,
                &desc,
            )?)
            .await;
        }
        if let Some(project) = &self.project {
            return self.project_action(project, op, p).await;
        }
        let request = file_request(&self.root, op, p, props.contains_key("path"))?;
        let mut out = visual::call_linked(request).await?;
        if crate::files::by_tool(op).is_some() {
            // A path returned by list must be usable as the next tool's input.
            crate::sharing::relative_paths(&mut out, &self.root);
        }
        Ok(out)
    }
}
pub(crate) fn file_request(root: &Path, op: &str, mut p: Value, has_path: bool) -> Result<Value> {
    if let Some(spec) = crate::files::by_tool(op) {
        spec.validate_arguments(&p)?;
        if matches!(
            spec.action,
            crate::files::Operation::ProposeChangeSet | crate::files::Operation::GetChangeSet
        ) {
            return Ok(json!({"op":spec.wire,"plan":p,"root":root}));
        }
        let path = match p["path"].as_str() {
            Some("" | ".") | None if op == "list" => root.to_owned(),
            _ => scoped(root, required(&p, "path")?)?,
        };
        p["path"] = json!(path);
        p["root"] = json!(root);
        p["op"] = json!(spec.wire);
        return Ok(p);
    }
    if has_path {
        let path = scoped(root, required(&p, "path")?)?;
        p["path"] = json!(path);
        p["root"] = json!(root);
    }
    if matches!(op, "ask" | "query") {
        let mut sources = vec![
            json!({"path":p["path"],"root":root,"sheet":p["sheet"],"range":p["range"],"languages":p["languages"],"revision":p["revision"]}),
        ];
        if let Some(extra) = p
            .as_object_mut()
            .and_then(|obj| obj.remove("additionalFiles"))
        {
            let items = extra.as_array().context("Expected additionalFiles array")?;
            ensure!(items.len() <= 11, "Attach up to 11 additional files");
            for item in items {
                let path = scoped(root, required(item, "path")?)?;
                sources.push(json!({"path":path,"root":root,"sheet":item["sheet"],"range":item["range"],"languages":item["languages"],"revision":item["revision"]}));
            }
        }
        p["sources"] = json!(sources);
    }
    p["op"] = json!(match op {
        "export" if p["exportId"].is_string() => "pdfChunk",
        "export" if crate::pdf::has_pdf(&p) => {
            p["mode"] = json!("pdfExport");
            p["origin"] = json!(root);
            "start"
        }
        "dataset_calculation" => {
            p["origin"] = json!(root);
            "datasetCalculation"
        }
        "version_diff" => "versionDiff",
        "ask" | "enrich" | "ocr" | "version_restore" | "replace_original" => {
            p["mode"] = json!(op);
            p["origin"] = json!(root);
            "start"
        }
        "job" | "cancel" => {
            p["origin"] = json!(root);
            op
        }
        "proposals" => {
            p["root"] = json!(root);
            op
        }
        "providers" => "providerChoices",
        "export" => {
            ensure!(
                p["format"].is_null() && p["range"].is_null(),
                "format and range require a PDF"
            );
            "open"
        }
        _ => op,
    });
    Ok(p)
}

impl ServerHandler for Access {
    fn get_info(&self) -> ServerConfig {
        let identity = Implementation::new(env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"))
            .with_title("Rowbin");
        let instructions = if self.share.is_some() {
            "Use relative paths. Inspect before editing. For responses with a job id and status, poll rowbin_job. Ask the user to review waiting jobs in Rowbin."
        } else if self.project.is_some() {
            "Use rowbin_project first. All tools are restricted to this project. Changes require review in Rowbin."
        } else {
            "Use paths relative to the selected root. Inspect before proposing. The user reviews changes in Rowbin."
        };
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(identity)
            .with_instructions(instructions)
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let tools = if let Some(id) = &self.share {
            let items = call(json!({"op":"shareCatalog","id":id}))
                .await
                .map_err(|_| ErrorData::internal_error("Share unavailable", None))?;
            serde_json::from_value(items)
                .map_err(|_| ErrorData::internal_error("Invalid tool catalog", None))?
        } else {
            self.tools()
        };
        Ok(ListToolsResult::with_all_items(tools))
    }
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let p = Value::Object(request.arguments.unwrap_or_default());
        let result = match self.invoke(&request.name, p).await {
            Ok(v) => {
                let value = if v.is_object() { v } else { json!({"items":v}) };
                let link = value["appLink"].as_str().map(String::from);
                let mut result = CallToolResult::structured(value);
                if let Some(link) = link {
                    result
                        .content
                        .push(ContentBlock::text(format!("Open in Rowbin · {link}")));
                }
                result
            }
            Err(e) => CallToolResult::error(vec![ContentBlock::text(format!("{e:#}"))]),
        };
        Ok(result.into())
    }
}
pub async fn serve_share(id: &str) -> Result<()> {
    call(json!({"op":"shareCatalog","id":id})).await?;
    let access = Access {
        root: PathBuf::new(),
        project: None,
        share: Some(id.into()),
    };
    access.serve(transport::stdio()).await?.waiting().await?;
    Ok(())
}
pub async fn serve(root: PathBuf, project: Option<String>) -> Result<()> {
    let root = root.canonicalize().context("Cannot open MCP root")?;
    ensure!(root.is_dir(), "MCP root must be a folder");
    let access = Access {
        root,
        project,
        share: None,
    };
    if let Some(id) = &access.project {
        access.project_action(id, "project", json!({})).await?;
    }
    access.serve(transport::stdio()).await?.waiting().await?;
    Ok(())
}

pub fn validate_url(url: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(url)?;
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Keep credentials out of server URLs"
    );
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))),
        "Use HTTPS or a loopback HTTP endpoint"
    );
    Ok(url)
}
pub fn args(p: &Value) -> Result<Vec<String>> {
    p["args"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| {
            a.as_str()
                .map(String::from)
                .context("Arguments must be strings")
        })
        .collect()
}
pub fn validate_server(cfg: &Value) -> Result<()> {
    required(cfg, "name")?;
    for key in cfg
        .as_object()
        .context("Expected server configuration")?
        .keys()
    {
        ensure!(
            matches!(
                key.as_str(),
                "name"
                    | "enabled"
                    | "description"
                    | "command"
                    | "args"
                    | "url"
                    | "keySet"
                    | "tools"
            ),
            "Unsupported MCP setting. Set tokens separately with rowbin mcp token."
        );
    }
    if !cfg["tools"].is_null() {
        let tools = cfg["tools"]
            .as_array()
            .context("Expected a list of allowed tool names")?;
        ensure!(
            tools
                .iter()
                .all(|t| t.as_str().is_some_and(|s| !s.trim().is_empty())),
            "Expected non-empty tool names"
        );
    }
    if let Some(url) = cfg["url"].as_str().filter(|s| !s.is_empty()) {
        validate_url(url)?;
    } else {
        let executable = Path::new(required(cfg, "command")?);
        ensure!(
            executable.is_absolute() && executable.is_file(),
            "Set an absolute executable path"
        );
        args(cfg)?;
    }
    Ok(())
}
/// Ignore caller-supplied keySet flags. A token is supplied separately and
/// never becomes part of a stored server spec, job or approval.
pub fn save_settings(db: &Store, servers: &Value, request: &Value) -> Result<()> {
    let previous = db.setting("servers")?;
    let mut next = servers
        .as_array()
        .context("Configure an MCP server first")?
        .clone();
    let token = request["secret"].as_str();
    let name = request["secretFor"].as_str();
    if token.is_some() {
        ensure!(
            name.is_some()
                && next
                    .iter()
                    .any(|s| s["name"].as_str() == name && s["url"].is_string()),
            "Choose an HTTP server for this token"
        );
    }
    let old = previous.as_array().into_iter().flatten();
    for server in &mut next {
        let saved = old
            .clone()
            .find(|s| s["name"] == server["name"] && s["keySet"] == true);
        let matching = server["name"].as_str() == name;
        let changed = saved.is_some_and(|s| s["url"] != server["url"]);
        if changed && (!matching || token.is_none()) {
            bail!("Re-enter or remove the token when changing the server URL")
        }
        let mut present = saved.is_some();
        if matching && let Some(value) = token {
            if !value.is_empty() {
                credentials::store(server, value)?
            }
            present = !value.is_empty();
        }
        server["keySet"] = json!(present);
    }
    for old in old.filter(|s| s["keySet"] == true) {
        if !next
            .iter()
            .any(|s| s["name"] == old["name"] && s["url"] == old["url"] && s["keySet"] == true)
        {
            credentials::store(old, "")?;
        }
    }
    db.set("servers", &Value::Array(next))
}
pub fn allowed(cfg: &Value, name: &str) -> bool {
    cfg["tools"]
        .as_array()
        .is_none_or(|tools| tools.iter().any(|item| item == name))
}
async fn connect(cfg: &Value) -> Result<RunningService<RoleClient, ()>> {
    validate_server(cfg)?;
    if let Some(url) = cfg["url"].as_str().filter(|s| !s.is_empty()) {
        let mut config = StreamableHttpClientTransportConfig::with_uri(url.to_owned());
        if let Some(token) = credentials::read(cfg)? {
            config = config.auth_header(token)
        }
        let stream = StreamableHttpClientTransport::with_client(providers::client()?, config);
        return Ok(().serve(stream).await?);
    }
    let mut cmd = tokio::process::Command::new(required(cfg, "command")?);
    cmd.env_clear().args(args(cfg)?);
    for k in [
        "PATH",
        "HOME",
        "LANG",
        "TMPDIR",
        "USER",
        "ROWBIN_HOME",
        #[cfg(windows)]
        "LOCALAPPDATA",
        #[cfg(windows)]
        "SystemRoot",
    ] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    let transport = TokioChildProcess::new(cmd)?;
    Ok(().serve(transport).await?)
}
/// Each explicitly enabled server runs only for discovery or a requested call.
pub async fn external(cfg: &Value, action: Option<(&str, Value)>) -> Result<Value> {
    if let Some((name, _)) = &action {
        ensure!(
            allowed(cfg, name),
            "This MCP tool is not enabled for this server"
        );
    }
    tokio::time::timeout(Duration::from_secs(60), async {
        let service = connect(cfg).await?;
        let result = if let Some((name, args)) = action {
            let req = CallToolRequestParams::new(name.to_string()).with_arguments(
                args.as_object()
                    .context("Use a JSON argument object")?
                    .clone(),
            );
            let result = service.call_tool(req).await?;
            if result.is_error == Some(true) {
                bail!(
                    "MCP tool returned an error: {}",
                    serde_json::to_string(&result.content)?
                )
            }
            result
                .structured_content
                .unwrap_or(serde_json::to_value(result.content)?)
        } else {
            let mut tools = service.list_all_tools().await?;
            tools.retain(|tool| allowed(cfg, &tool.name));
            json!(tools)
        };
        service.cancel().await?;
        Ok(result)
    })
    .await
    .context("MCP server timed out")?
}
