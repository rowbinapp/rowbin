mod changes_cli;
mod chart_cli;
mod mcp_setup;
mod project_cli;
use anyhow::{Context, Result, bail, ensure};
use clap::{Args, Parser, Subcommand};
use rowbin::{
    files::Operation,
    mcp, service,
    store::{canonical, required},
};
use rowbin_transport::call;
use serde_json::{Value, json};
use std::{
    io::{IsTerminal, Read},
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

#[derive(Parser)]
#[command(
    name = "rowbin",
    version,
    about = "Local file editor, analyst and agent workspace"
)]
struct Cli {
    /// Print one JSON document, including structured errors.
    #[arg(long, global = true)]
    json: bool,
    /// Stream job events as newline-delimited JSON.
    #[arg(long, global = true, conflicts_with = "json")]
    stream: bool,
    /// Return the job ID immediately. Monitor it with rowbin job.
    #[arg(long, global = true)]
    detach: bool,
    /// Override the OCR languages for PDF inspect, query, Ask or export.
    #[arg(long, global = true)]
    pdf_languages: Option<String>,
    #[command(subcommand)]
    command: Cmd,
}
#[derive(Args)]
struct Source {
    path: PathBuf,
    #[arg(long)]
    sheet: Option<String>,
    #[arg(
        long,
        help = "Cell range (A1:C20) or 1-based page, line or paragraph range (3:8)"
    )]
    range: Option<String>,
}
impl Source {
    fn params(&self, op: &str) -> Result<Value> {
        Ok(json!({"op":op,"path":absolute(&self.path)?,"sheet":self.sheet,"range":self.range}))
    }
}
#[derive(Args)]
struct Options {
    #[arg(long)]
    provider: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    thread: Option<String>,
    /// Apply a private action template to the current sources.
    #[arg(long, conflicts_with = "skill")]
    template: Option<String>,
    /// Legacy alias for custom instructions or a previous built-in.
    #[arg(long)]
    skill: Option<String>,
}
impl Options {
    fn add(&self, mut request: Value) -> Value {
        request["op"] = json!("start");
        request["provider"] = json!(self.provider);
        request["model"] = json!(self.model);
        request["thread"] = json!(self.thread);
        request["skill"] = json!(self.skill);
        request["template"] = json!(self.template);
        request
    }
}
#[derive(Subcommand)]
enum Templates {
    /// List local templates without printing their instructions.
    List,
    /// Read the saved instructions and field names for a template.
    Show { name: String },
}
#[derive(Args)]
struct EvidencePage {
    #[arg(long,value_parser=["included","review","filtered","all"])]
    section: Option<String>,
    #[arg(long, default_value_t = 0)]
    offset: u64,
    #[arg(long, default_value_t = 50)]
    limit: usize,
}
impl EvidencePage {
    fn apply(&self, mut p: Value) -> Value {
        p["section"] = json!(self.section);
        p["offset"] = json!(self.offset);
        p["limit"] = json!(self.limit);
        p
    }
}
#[derive(Subcommand)]
enum OcrPacks {
    /// List bundled, installed, and downloadable offline OCR language packs.
    List,
    /// Download and SHA-256-verify one or more catalog OCR language packs.
    Install {
        #[arg(required = true)]
        codes: Vec<String>,
    },
    /// Remove a previously downloaded or imported OCR language pack.
    Remove { code: String },
    /// Import a local Tesseract .traineddata file for offline OCR.
    Import {
        path: PathBuf,
        #[arg(long)]
        code: String,
        #[arg(long)]
        label: Option<String>,
    },
    /// Set the default OCR languages shared across PDF Reader, new projects, and CLI (or --reset).
    Default {
        languages: Option<String>,
        #[arg(long)]
        reset: bool,
    },
}
#[derive(Subcommand)]
enum Dataset {
    /// Count rows or sum a column across all matching rows.
    Calculation {
        path: PathBuf,
        #[arg(long)]
        sum: Option<String>,
        #[arg(long)]
        search: Option<String>,
        #[arg(long)]
        revision: Option<String>,
        #[command(flatten)]
        page: EvidencePage,
    },
}
#[derive(Subcommand)]
enum Cmd {
    /// Plan and review file moves, renames and new folders.
    #[command(subcommand)]
    Changes(changes_cli::Changes),
    /// Analyze read-only CSV, TSV and Parquet datasets.
    #[command(subcommand)]
    Dataset(Dataset),
    /// Manage offline OCR language packs and default OCR languages.
    #[command(subcommand)]
    OcrPacks(OcrPacks),
    /// Create or inspect a profile-local deep link.
    Link(chart_cli::Link),
    /// Build, review, refresh and export charts in the local workspace.
    #[command(subcommand)]
    Chart(chart_cli::Chart),
    /// Open a document or a rowbin:// link in the installed desktop application.
    Open {
        path: PathBuf,
    },
    /// Create a new file without overwriting existing data.
    New {
        path: PathBuf,
    },
    /// List regular files and folders, including files without a built-in editor.
    List {
        #[arg(default_value = ".")]
        path: PathBuf,
        /// Only show files with a built-in reader, plus folders.
        #[arg(long)]
        supported_only: bool,
    },
    /// Create one directory in an existing folder.
    Mkdir {
        path: PathBuf,
    },
    /// Move or rename a file with its working copy, links and history.
    #[command(visible_alias = "rename")]
    Move(FileTransfer),
    /// Copy the working file without changing the original or its draft.
    Duplicate(FileTransfer),
    /// Send a file to the system Trash. Requires --confirm.
    Trash {
        path: PathBuf,
        #[arg(long)]
        revision: Option<String>,
        #[arg(long,required=true,action=clap::ArgAction::SetTrue)]
        confirm: bool,
    },
    /// Recognize PDF pages offline and cache the searchable text.
    Ocr {
        path: PathBuf,
        /// A page or an inclusive range such as 2:7.
        #[arg(long)]
        range: Option<String>,
        /// Comma-separated installed OCR language codes (defaults to workspace OCR languages).
        #[arg(long)]
        languages: Option<String>,
        /// Reprocess cached pages and check for uncovered text.
        #[arg(long)]
        force: bool,
    },
    /// Inspect numbered PDF pages, lines, paragraphs or rows.
    Inspect {
        #[command(flatten)]
        source: Source,
        #[arg(long)]
        search: Option<String>,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long, default_value_t = 80)]
        limit: usize,
        /// Sort dataset rows by this column before paging.
        #[arg(long)]
        sort: Option<String>,
        /// Skip this many dataset columns.
        #[arg(long, default_value_t = 0)]
        column_offset: usize,
        #[arg(long, requires = "sort")]
        descending: bool,
        /// Summarize this dataset column across all matching rows.
        #[arg(long)]
        stats: Option<String>,
    },
    /// Run a read-only SQL query against data, data2, ... with source _row.
    Query {
        sql: String,
        #[arg(long, required = true)]
        file: Vec<PathBuf>,
        #[arg(long)]
        sheet: Option<String>,
        #[arg(
            long,
            help = "Cell range (A1:C20) or 1-based page, line or paragraph range (3:8)"
        )]
        range: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        /// Capture physical _row values for a later enrichment.
        #[arg(long)]
        select_for: Option<usize>,
        /// Use DuckDB for a smaller CSV or TSV too.
        #[arg(long, value_parser=["auto","duckdb","sqlite"],default_value="auto")]
        engine: String,
        /// Stream the complete DuckDB result to a new local CSV.
        #[arg(long, conflicts_with_all=["limit","select_for","proposal_id"])]
        export: Option<PathBuf>,
        /// Include pending enrichment columns without changing the file.
        #[arg(long)]
        proposal_id: Option<String>,
    },
    /// Chat with or without attached files. Repeat --file for additional sources.
    Ask {
        #[arg(required_unless_present = "template")]
        prompt: Option<String>,
        #[arg(long)]
        file: Vec<PathBuf>,
        #[arg(long)]
        sheet: Option<String>,
        #[arg(
            long,
            help = "Cell range (A1:C20) or 1-based page, line or paragraph range (3:8)"
        )]
        range: Option<String>,
        #[command(flatten)]
        options: Options,
    },
    /// Enrich rows into reviewable new columns.
    Enrich {
        #[command(flatten)]
        source: Source,
        #[arg(long, value_delimiter = ',', required_unless_present = "template")]
        fields: Vec<String>,
        #[arg(long)]
        selection_id: Option<String>,
        /// Review the selected rows and provider before starting row requests.
        #[arg(long)]
        preview: bool,
        #[arg(long)]
        prompt: Option<String>,
        #[command(flatten)]
        options: Options,
    },
    /// Stage a JSON array of edits. Use - for stdin.
    Propose {
        path: PathBuf,
        #[arg(long)]
        changes: String,
        #[arg(long)]
        revision: Option<String>,
    },
    #[command(subcommand)]
    Proposals(Proposal),
    /// Keep a reviewed proposal as a new local version by default.
    Apply {
        id: String,
        /// Explicitly replace the original and keep a backup in history.
        #[arg(long)]
        save: bool,
        /// Write a separate new file without overwriting an existing one.
        #[arg(long, conflicts_with = "save")]
        to: Option<PathBuf>,
    },
    /// Compare, pin and restore saved versions, or set local history depth.
    #[command(subcommand)]
    Versions(Versions),
    Reject {
        id: String,
    },
    /// List unsaved drafts without including their contents.
    Drafts,
    /// Read the revision, draft flag and disk conflict state of a file.
    Status {
        path: PathBuf,
        /// Allow organization of an encrypted, damaged or oversized file without opening it.
        #[arg(long)]
        metadata_fallback: bool,
    },
    /// Discard a draft or detach a clean local version. Use the revision from status.
    Discard {
        path: PathBuf,
        #[arg(long)]
        revision: String,
    },
    /// Save a working version locally or update a regular file.
    Save {
        path: PathBuf,
        /// Explicitly publish a local version to its original path.
        #[arg(long)]
        replace_original: bool,
        #[arg(long)]
        revision: Option<String>,
    },
    /// Write a new copy. PDFs also support searchable-pdf, txt and md.
    Export {
        path: PathBuf,
        #[arg(long)]
        to: PathBuf,
        #[arg(long,value_parser=["pdf","searchable-pdf","txt","md"])]
        format: Option<String>,
        #[arg(long)]
        range: Option<String>,
    },
    Jobs {
        #[arg(long)]
        thread: Option<String>,
    },
    Job {
        id: String,
        #[arg(long, default_value_t = 0)]
        after: i64,
    },
    /// Follow a detached or previously approved job. Use --stream for NDJSON.
    Watch {
        id: String,
    },
    Cancel {
        id: String,
    },
    Resume {
        id: String,
    },
    /// Answer one specific pending external action.
    Approve {
        id: String,
        approval: String,
        #[arg(long)]
        deny: bool,
    },
    #[command(subcommand)]
    Providers(Providers),
    /// Connect agents to Rowbin or use external MCP servers.
    #[command(subcommand)]
    Mcp(Mcp),
    /// Manage private, indexed document projects, pages, and registers.
    #[command(subcommand)]
    Project(project_cli::Project),
    /// Browse private action templates.
    #[command(subcommand)]
    Templates(Templates),
    /// List registered commands, templates and servers alongside the provider settings.
    Settings,
    /// Register server, command, or template preferences from a JSON array.
    Configure {
        #[arg(value_parser=["servers","commands","templates","skills"])]
        name: String,
        #[arg(long)]
        from: PathBuf,
    },
    /// Request a named command. Arguments after -- are passed literally.
    Run {
        name: String,
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Check the local workspace connection.
    Health,
    #[command(hide = true)]
    Service,
}
#[derive(Subcommand)]
enum Versions {
    /// Keep 2–1,000 recent versions per file in this profile (default 10).
    /// Lowering the limit removes older unprotected versions on each file's next save.
    Limit { count: i64 },
    /// List saved versions, newest first, including pins and the active local version.
    List { path: PathBuf },
    /// Compare a saved version with the working copy or another version.
    Diff {
        path: PathBuf,
        from: String,
        #[arg(default_value = "current")]
        to: String,
        #[arg(long, default_value_t = 0)]
        offset: usize,
        #[arg(long, default_value_t = 100)]
        limit: usize,
    },
    /// Restore as a new local version and leave the original unchanged.
    Restore {
        path: PathBuf,
        version: String,
        #[arg(long)]
        revision: Option<String>,
    },
    /// Keep a version when older history is pruned.
    Pin { path: PathBuf, version: String },
    /// Return a version to automatic retention.
    Unpin { path: PathBuf, version: String },
}
#[derive(Subcommand)]
enum Proposal {
    List,
    Show { id: String },
}
#[derive(Subcommand)]
enum Providers {
    List,
    /// Search the offline models.dev snapshot. Pass --provider for model details.
    Catalog {
        #[arg(long)]
        search: Option<String>,
        #[arg(long)]
        provider: Option<String>,
        /// Explicitly replace the cached catalog from models.dev.
        #[arg(long)]
        refresh: bool,
    },
    Check {
        id: String,
    },
    Models {
        id: String,
    },
    Default {
        id: String,
    },
    Remove {
        id: String,
    },
    /// Configure an endpoint or override a provider CLI path.
    Set {
        id: String,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        preset: Option<String>,
        #[arg(long, value_parser=["chat","responses","anthropic","gemini"])]
        protocol: Option<String>,
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        command: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        api_key_stdin: bool,
        #[arg(long)]
        default: bool,
    },
}
#[derive(Subcommand)]
enum Mcp {
    #[command(flatten)]
    Setup(mcp_setup::Setup),
    /// Host the Rowbin MCP server over stdin/stdout, scoped to one root.
    Serve {
        #[arg(long, required_unless_present = "share", conflicts_with = "share")]
        root: Option<PathBuf>,
        /// Use a revocable access grant configured in Settings.
        #[arg(long, conflicts_with = "project")]
        share: Option<String>,
        /// Use the Rowbin profile that issued this grant.
        #[cfg(windows)]
        #[arg(long, requires = "share")]
        profile: Option<PathBuf>,
        /// Limit this server to one project under the root. Exposes only project tools.
        #[arg(long)]
        project: Option<String>,
    },
    /// List user-configured servers.
    List,
    /// Set an HTTP server's bearer token from standard input, or remove it with --clear.
    Token {
        name: String,
        #[arg(long)]
        clear: bool,
    },
    /// Connect and enumerate an enabled server's tools.
    Tools { name: String },
    /// Request a tool call with a review step.
    Call {
        server: String,
        tool: String,
        #[arg(long, default_value = "{}")]
        arguments: String,
    },
}
#[derive(Args)]
struct FileTransfer {
    path: PathBuf,
    /// An unused filename in an existing directory.
    #[arg(long)]
    to: PathBuf,
    /// Refuse the operation if the file has changed since status.
    #[arg(long)]
    revision: Option<String>,
}
pub(crate) fn file_path(path: &Path) -> Result<PathBuf> {
    ensure!(!path.is_symlink(), "Cannot follow symlinks");
    absolute(path)
}
fn absolute(path: &Path) -> Result<PathBuf> {
    canonical(&std::path::absolute(path)?)
}
fn stdin() -> Result<String> {
    let mut buf = String::new();
    std::io::stdin()
        .take(8 * 1024 * 1024 + 1)
        .read_to_string(&mut buf)?;
    ensure!(buf.len() <= 8 * 1024 * 1024, "Standard input exceeds 8 MiB");
    Ok(buf)
}
fn sources(
    files: &[PathBuf],
    sheet: &Option<String>,
    range: &Option<String>,
) -> Result<Vec<Value>> {
    files
        .iter()
        .enumerate()
        .map(|(i, file)| {
            let mut source = json!({"path":absolute(file)?});
            if i == 0 {
                source["sheet"] = json!(sheet);
                source["range"] = json!(range);
            }
            Ok(source)
        })
        .collect()
}
async fn file_revision(path: &Path, rev: &Option<String>) -> Result<Value> {
    if let Some(key) = rev {
        return Ok(json!(key));
    }
    Ok(call(json!({"op":Operation::Status.wire(),"path":path,"metadataFallback":true})).await?["revision"].clone())
}

async fn revision(path: &Path, rev: &Option<String>) -> Result<Value> {
    if let Some(key) = rev {
        return Ok(json!(key));
    }
    Ok(call(json!({"op":"stat","path":path})).await?["revision"].clone())
}
fn open_app(file: &Path) -> Result<()> {
    ensure!(
        file.is_file() || file.to_string_lossy().starts_with("rowbin://"),
        "File does not exist"
    );
    let exe = std::env::current_exe()?;
    #[cfg(not(target_os = "macos"))]
    {
        let gui = exe.with_file_name(format!("rowbin-desktop{}", std::env::consts::EXE_SUFFIX));
        ensure!(gui.is_file(), "Install Rowbin first");
        std::process::Command::new(gui).arg(file).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        let candidate = exe
            .ancestors()
            .find(|p| p.extension().is_some_and(|e| e == "app"));
        let portable = exe.with_file_name("Rowbin.app");
        let app = candidate
            .or_else(|| portable.is_dir().then_some(portable.as_path()))
            .unwrap_or_else(|| Path::new("/Applications/Rowbin.app"));
        if app.exists() {
            let status = std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg(app)
                .arg(file)
                .status()?;
            ensure!(status.success(), "Could not open Rowbin");
        } else {
            let gui = exe.with_file_name("rowbin-desktop");
            ensure!(gui.exists(), "Install Rowbin.app first");
            std::process::Command::new(gui).arg(file).spawn()?;
        }
    }
    Ok(())
}
impl Cli {
    async fn request(&self) -> Result<Value> {
        let mut p = match &self.command {
            Cmd::Service => {
                service::serve().await?;
                return Ok(Value::Null);
            }
            Cmd::Project(command) => command.request()?,
            Cmd::Mcp(Mcp::Setup(setup)) => {
                ensure!(!self.stream && !self.detach, "MCP setup is synchronous. Use --json for structured output.");
                return setup.run(self.json).await;
            }
            Cmd::Mcp(Mcp::Serve {
                root,
                project,
                share,
                #[cfg(windows)]
                profile,
            }) => {
                #[cfg(windows)]
                if let Some(dir) = profile {
                    ensure!(dir.is_absolute(), "Choose an absolute profile path");
                    // SAFETY: set_var is thread-safe on Windows. This process
                    // only serves this grant and starts its broker if needed.
                    unsafe { std::env::set_var("ROWBIN_HOME", dir) };
                }
                if let Some(id) = share {
                    mcp::serve_share(id).await?;
                } else {
                    mcp::serve(root.clone().context("Choose a root")?, project.clone()).await?;
                }
                return Ok(Value::Null);
            }
            Cmd::Link(link) => link.request()?,
            Cmd::Chart(chart) => return chart.request().await,
            Cmd::Open { path } => {
                if path.to_string_lossy().starts_with("rowbin://") {
                    call(json!({"op":"resolveLink","url":path})).await?;
                    open_app(path)?;
                } else {
                    open_app(&absolute(path)?)?;
                }
                return Ok(json!({"opened":path}));
            }
            Cmd::Dataset(Dataset::Calculation{path,sum,search,revision,page})=>page.apply(json!({"op":"datasetCalculation","path":absolute(path)?,"sum":sum,"search":search,"revision":revision})),
            Cmd::Changes(cmd) => cmd.request()?,
            Cmd::Health => json!({"op":"health"}),
            Cmd::Settings => json!({"op":"settings"}),
            Cmd::Templates(Templates::List) => json!({"op":"templates","action":"list"}),
            Cmd::Templates(Templates::Show { name }) => {
                json!({"op":"templates","action":"show","name":name})
            }
            Cmd::OcrPacks(OcrPacks::List) => json!({"op":"ocrPacks"}),
            Cmd::OcrPacks(OcrPacks::Install { codes }) => {
                let mut last = Value::Null;
                for code in codes {
                    last = call(json!({"op":"ocrPackInstall","code":code})).await?;
                }
                return Ok(last);
            }
            Cmd::OcrPacks(OcrPacks::Remove { code }) => {
                json!({"op":"ocrPackRemove","code":code})
            }
            Cmd::OcrPacks(OcrPacks::Import { path, code, label }) => {
                json!({"op":"ocrPackImport","path":absolute(path)?,"code":code,"label":label})
            }
            Cmd::OcrPacks(OcrPacks::Default { languages, reset }) => {
                if *reset {
                    json!({"op":"setSettings","name":"ocrLanguages","value":Value::Null})
                } else {
                    let value = languages
                        .as_deref()
                        .context("Provide comma-separated language codes or pass --reset")?;
                    json!({"op":"setSettings","name":"ocrLanguages","value":value})
                }
            }
            Cmd::Status { path,metadata_fallback } => json!({"op":Operation::Status.wire(),"path":file_path(path)?,"metadataFallback":metadata_fallback}),
            Cmd::Drafts => json!({"op":"drafts"}),
            Cmd::Discard { path, revision } => {
                json!({"op":"discard","path":absolute(path)?,"revision":revision})
            }
            Cmd::Watch { id } => return self.watch(&json!({"id":id})).await,
            Cmd::New { path } => json!({"op":Operation::Create.wire(),"path":file_path(path)?}),
            Cmd::List { path,supported_only } => json!({"op":Operation::List.wire(),"path":file_path(path)?,"supportedOnly":supported_only}),
            Cmd::Mkdir{path}=>json!({"op":Operation::Mkdir.wire(),"path":file_path(path)?}),
            Cmd::Move(file)|Cmd::Duplicate(file)=>{
                let op=if matches!(self.command,Cmd::Move(_)){Operation::Move}else{Operation::Duplicate};
                let path=file_path(&file.path)?;
                json!({"op":op.wire(),"path":path,"to":file_path(&file.to)?,"revision":file_revision(&path,&file.revision).await?})
            }
            Cmd::Trash{path,revision:rev,confirm}=>{
                ensure!(*confirm,"Trash requires --confirm");
                let path=file_path(path)?;
                json!({"op":Operation::Trash.wire(),"path":path,"revision":file_revision(&path,rev).await?})
            }
            Cmd::Ocr {
                path,
                range,
                languages,
                force,
            } => {
                let mut req = json!({"op":"start","mode":"ocr","path":absolute(path)?,"range":range,"force":force});
                if let Some(languages) = languages {
                    req["languages"] = json!(languages);
                }
                req
            }
            Cmd::Inspect {
                source,
                search,
                offset,
                limit,
                sort,
                descending,
                stats,
                column_offset,
            } => {
                let mut p = source.params("inspect")?;
                p["offset"] = json!(offset);
                p["limit"] = json!(limit);
                p["search"] = json!(search);
                p["sort"] = json!(sort);
                p["columnOffset"] = json!(column_offset);
                p["descending"] = json!(descending);
                p["stats"] = json!(stats);
                p
            }
            Cmd::Query {
                sql,
                file,
                sheet,
                range,
                limit,
                select_for,
                proposal_id,
                engine,
                export,
            } => {
                let to = export.as_deref().map(absolute).transpose()?;
                json!({"op":if to.is_some(){"datasetExport"}else{"query"},"sql":sql,"sources":sources(file,sheet,range)?,"limit":limit,"selectFor":select_for,"proposalId":proposal_id,"engine":engine,"to":to})
            }
            Cmd::Ask {
                prompt,
                file,
                sheet,
                range,
                options,
            } => options
                .add(json!({"mode":"ask","prompt":prompt,"sources":sources(file,sheet,range)?})),
            Cmd::Enrich {
                source,
                selection_id,
                preview,
                fields,
                options,
                prompt,
            } => {
                let mut p = source.params("start")?;
                p["mode"] = json!("enrich");
                p["fields"] = json!(fields);
                p["selectionId"] = json!(selection_id);
                p["preview"] = json!(preview);
                p["prompt"] = json!(prompt);
                options.add(p)
            }
            Cmd::Propose {
                path,
                changes,
                revision: rev,
            } => {
                let edits: Value = serde_json::from_str(&if changes == "-" {
                    stdin()?
                } else {
                    changes.clone()
                })?;
                let path = absolute(path)?;
                json!({"op":"propose","path":path,"changes":edits,"revision":revision(&path,rev).await?})
            }
            Cmd::Proposals(Proposal::List) => json!({"op":"proposals"}),
            Cmd::Proposals(Proposal::Show { id }) => json!({"op":"proposals","id":id}),
            Cmd::Versions(cmd) => match cmd {
                Versions::Limit { count } => json!({"op":"setSettings","name":"versionHistoryLimit","value":count}),
                Versions::List { path } => json!({"op":"versions","path":absolute(path)?}),
                Versions::Diff {
                    path,
                    from,
                    to,
                    offset,
                    limit,
                } => {
                    json!({"op":"versionDiff","path":absolute(path)?,"from":from,"to":to,"offset":offset,"limit":limit})
                }
                Versions::Pin { path, version } | Versions::Unpin { path, version } => {
                    json!({"op":"versionPin","path":absolute(path)?,"version":version,"pinned":matches!(cmd,Versions::Pin{..})})
                }
                Versions::Restore {
                    path,
                    version,
                    revision: rev,
                } => {
                    let path = absolute(path)?;
                    json!({"op":"restoreVersion","path":path,"version":version,"revision":revision(&path,rev).await?})
                }
            },
            Cmd::Apply { id, save, to } => {
                json!({"op":"apply","id":id,"save":save,"to":to.as_deref().map(absolute).transpose()?})
            }
            Cmd::Reject { id } => json!({"op":"reject","id":id}),
            Cmd::Save {
                path,
                replace_original,
                revision: rev,
            } => {
                let path = absolute(path)?;
                json!({"op":"save","path":path,"replaceOriginal":replace_original,"revision":revision(&path,rev).await?})
            }
            Cmd::Export {
                path,
                to,
                format,
                range,
            } if rowbin::formats::kind(path)? == "pdf" => {
                json!({"op":"start","mode":"pdfExport","path":absolute(path)?,"to":absolute(to)?,"format":format,"range":range})
            }
            Cmd::Export {
                path,
                to,
                format,
                range,
            } => {
                ensure!(
                    format.is_none() && range.is_none(),
                    "--format and --range on export require a PDF"
                );
                let file = call(json!({"op":"open","path":absolute(path)?})).await?;
                if file["engine"] == "duckdb" {
                    return call(json!({"op":"datasetExport","sources":[{"path":file["path"],"revision":file["revision"]}],
                        "view":{},"to":absolute(to)?})).await;
                }
                ensure!(
                    file["kind"] == rowbin::formats::kind(to)?,
                    "Use the same output extension"
                );
                json!({"op":"create","path":absolute(to)?,"data":file["data"]})
            }
            Cmd::Jobs { thread } => json!({"op":"jobs","thread":thread}),
            Cmd::Job { id, after } => json!({"op":"job","id":id,"after":after}),
            Cmd::Resume { id } => json!({"op":"resume","id":id}),
            Cmd::Cancel { id } => json!({"op":"cancel","id":id}),
            Cmd::Approve { id, approval, deny } => {
                json!({"op":"approve","id":id,"approval":approval,"allow":!deny})
            }
            Cmd::Providers(cmd) => match cmd {
                Providers::Catalog {
                    search,
                    provider,
                    refresh,
                } => {
                    if *refresh {
                        call(json!({"op":"refreshCatalog"})).await?;
                    }
                    json!({"op":"providerCatalog","search":search,"provider":provider})
                }
                Providers::List => json!({"op":"providers"}),
                Providers::Check { id } => json!({"op":"providerCheck","id":id}),
                Providers::Models { id } => json!({"op":"providerModels","id":id}),
                Providers::Default { id } => json!({"op":"providerDefault","id":id}),
                Providers::Remove { id } => json!({"op":"providerRemove","id":id}),
                Providers::Set {
                    id,
                    label,
                    preset,
                    protocol,
                    url,
                    command,
                    model,
                    api_key_stdin,
                    default,
                } => {
                    let mut cfg = json!({"op":"providerSet","id":id,"preset":preset,"protocol":protocol,"label":label,"url":url,"command":command,"model":model,"default":default});
                    if *api_key_stdin {
                        cfg["apiKey"] = json!(stdin()?.trim());
                    }
                    cfg
                }
            },
            Cmd::Mcp(Mcp::List) => json!({"op":"servers"}),
            Cmd::Mcp(Mcp::Token { name, clear }) => {
                let secret = if *clear {
                    String::new()
                } else {
                    ensure!(
                        !std::io::stdin().is_terminal(),
                        "Pipe the token to standard input"
                    );
                    let input = stdin()?.trim().to_owned();
                    ensure!(!input.is_empty(), "Supply a token or use --clear");
                    input
                };
                json!({"op":"serverToken","secretFor":name,"secret":secret})
            }
            Cmd::Mcp(Mcp::Tools { name }) => json!({"op":"discover","name":name}),
            Cmd::Mcp(Mcp::Call {
                server,
                tool,
                arguments,
            }) => {
                json!({"op":"start","mode":"tool","server":server,"tool":tool,"arguments":serde_json::from_str::<Value>(arguments)?})
            }
            Cmd::Run { name, args } => {
                json!({"op":"start","mode":"command","name":name,"args":args})
            }
            Cmd::Configure { name, from } => {
                let content = if from == Path::new("-") {
                    stdin()?
                } else {
                    std::fs::read_to_string(from)?
                };
                json!({"op":"setSettings","name":name,"value":serde_json::from_str::<Value>(&content)?})
            }
        };
        if let Some(languages) = &self.pdf_languages {
            p["languages"] = json!(languages);
            if let Some(items) = p["sources"].as_array_mut() {
                for item in items {
                    item["languages"] = json!(languages);
                }
            }
        }
        let follow = matches!(p["op"].as_str(), Some("start" | "resume")) && !self.detach;
        let mut result = call(p).await?;
        if let Cmd::Project(command) = &self.command
            && command.wait()
        {
            return project_cli::wait(result).await;
        }
        if result["pdfPending"] == true && !self.detach {
            return Ok(self.watch(&result).await?["result"].take());
        }
        if follow {
            return self.watch(&result).await;
        }
        if let Some(obj) = result.as_object_mut() {
            obj.remove("data");
        }
        Ok(result)
    }
    async fn watch(&self, launch: &Value) -> Result<Value> {
        let id = required(launch, "id")?;
        if self.stream {
            println!("{launch}")
        } else if !self.json {
            eprintln!("Job {id}")
        }
        let mut after = 0;
        let mut answered = String::new();
        let mut pending = None;
        loop {
            let update = call(json!({"op":"job","id":id,"after":after})).await?;
            let events = update["events"].as_array().context("Missing events")?;
            for event in events {
                if self.stream {
                    println!("{event}")
                }
                after = event["cursor"].as_i64().unwrap_or(after);
                match event["type"].as_str() {
                    Some("approval") => pending = Some(event.clone()),
                    Some("decision" | "started") => pending = None,
                    Some("proposal") if !self.stream && !self.json => {
                        if let Some(id) = event["proposal"]["id"].as_str() {
                            eprintln!("Review with rowbin proposals show {id}");
                        }
                    }
                    _ => (),
                }
                if !self.json && !self.stream && event["type"] == "progress" {
                    let action = if event["unit"] == "document" {
                        "Processed documents"
                    } else if event["unit"] == "page" {
                        "Processed pages"
                    } else {
                        "Enriched"
                    };
                    eprintln!("{action} {} of {}", event["current"], event["total"]);
                }
            }
            if update["more"] == true {
                continue;
            }
            match update["status"].as_str() {
                Some("completed") => {
                    return Ok(
                        json!({"id":id,"status":"completed","thread":update["thread"],"result":update["result"]}),
                    );
                }
                Some("failed" | "cancelled" | "interrupted") => bail!(
                    "Job {id}: {}",
                    update["result"]["error"].as_str().unwrap_or("Interrupted")
                ),
                Some("waiting") => {
                    if let Some(event) = pending.as_ref() {
                        let approval = required(event, "id")?;
                        if answered != approval {
                            answered = approval.to_owned();
                            if self.json || self.stream || !std::io::stdin().is_terminal() {
                                return Ok(
                                    json!({"id":id,"status":"waiting","approval":event,"review":format!("rowbin approve {id} {approval}")}),
                                );
                            }
                            eprintln!(
                                "{}\nAllow this action? [y/N]",
                                serde_json::to_string_pretty(&event["action"])?
                            );
                            let mut response = String::new();
                            std::io::stdin().read_line(&mut response)?;
                            call(json!({"op":"approve","id":id,"approval":approval,"allow":matches!(response.trim(),"Y"|"y"|"yes")})).await?;
                        }
                    }
                }
                _ => (),
            }
            tokio::select! {
                _=tokio::signal::ctrl_c()=>{call(json!({"op":"cancel","id":id})).await?;bail!("Cancelled job {id}")}
                _=tokio::time::sleep(Duration::from_millis(150))=>()
            }
        }
    }
}
#[tokio::main(worker_threads = 4)]
async fn main() -> ExitCode {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("analytics-worker")) {
        return if rowbin::analytics::main().is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("pdf-worker")) {
        return match rowbin::pdf::worker::main(&std::env::args().nth(2).unwrap_or_default()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(_) => ExitCode::FAILURE,
        };
    }
    let args = match Cli::try_parse() {
        Ok(args) => args,
        Err(e) => {
            let structured = std::env::args_os()
                .take_while(|arg| arg != "--")
                .any(|arg| arg == "--json" || arg == "--stream");
            if !structured || !e.use_stderr() {
                e.exit();
            }
            println!("{}", json!({"error":e.to_string(),"exitCode":2}));
            return ExitCode::from(2);
        }
    };
    match args.request().await {
        Ok(mut data) => {
            // A partial execution is inspectable, but must stop scripts
            // which would otherwise assume every selected file moved.
            let interrupted = matches!(
                args.command,
                Cmd::Changes(changes_cli::Changes::Apply { .. })
            ) && data["status"] == "interrupted";
            if interrupted {
                data["exitCode"] = json!(3);
            }
            if !data.is_null() {
                if args.json || args.stream {
                    println!("{data}")
                } else if let Some(answer) = data["result"]["answer"].as_str() {
                    println!("{answer}");
                    if let Some(plan) = data["result"]["plan"].as_str()
                        && let Some(project) = data["result"]["project"].as_str()
                    {
                        eprintln!("Review with rowbin project plan {project} {plan}");
                    }
                } else {
                    println!("{}", serde_json::to_string_pretty(&data).unwrap());
                }
            }
            if interrupted {
                ExitCode::from(3)
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(e) => {
            let message = format!("{e:#}");
            let code = if message.contains("Conflict:") {
                3
            } else if message.contains("Cancelled") {
                130
            } else {
                1
            };
            if args.json || args.stream {
                println!("{}", json!({"error":message,"exitCode":code}))
            } else {
                eprintln!("{message}")
            }
            ExitCode::from(code)
        }
    }
}
