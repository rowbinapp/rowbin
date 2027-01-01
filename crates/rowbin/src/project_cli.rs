//! User-facing CLI for the same broker operations as the desktop and MCP.
//! Authority to accept suggestions lives here and in the desktop, never MCP.
use super::*;

#[derive(Args)]
pub struct Slice {
    #[arg(long)]
    view: Option<String>,
    #[arg(long)]
    kind: Option<String>,
    #[arg(long)]
    filter: Option<String>,
}
impl Slice {
    fn apply(&self, mut p: Value) -> Value {
        p["view"] = json!(self.view);
        p["kind"] = json!(self.kind);
        p["filter"] = json!(self.filter);
        p
    }
}
#[derive(Args)]
pub struct Preview {
    project: String,
    /// Describe the columns to extract, or pass a typed field list.
    #[arg(default_value = "")]
    prompt: String,
    /// JSON array of field labels or objects. Pass - to read JSON from stdin.
    #[arg(long)]
    fields: Option<String>,
    /// Only process the selected record IDs. Repeat for each document.
    #[arg(long)]
    file: Vec<String>,
    /// Limit to new records and records with changed sources.
    #[arg(long)]
    changed_only: bool,
    #[command(flatten)]
    slice: Slice,
    #[command(flatten)]
    options: Options,
}
#[derive(Subcommand)]
pub enum Workflow {
    /// List the project's saved workflows and last runs.
    List { project: String },
    /// Save a JSON definition (name, fields, required, prompt, kind, filter, view, shared). Use - for stdin.
    Save {
        project: String,
        definition: String,
        #[arg(long, requires = "version")]
        edit: Option<String>,
        #[arg(long, requires = "edit")]
        version: Option<i64>,
    },
    /// Inspect a definition, its pending review and recent history.
    Show { project: String, workflow: String },
    /// Check changed inputs without sending excerpts to a model.
    Preview {
        project: String,
        workflow: String,
        #[arg(long)]
        retry_skipped: bool,
        #[arg(long)]
        limit: Option<u64>,
        #[arg(long)]
        offset: Option<u64>,
    },
    /// Stage a batch for local review. Specify a provider to request extraction.
    Run {
        project: String,
        workflow: String,
        /// Token returned by preview.
        #[arg(long)]
        preview: String,
        #[arg(long)]
        retry_skipped: bool,
        #[arg(long)]
        provider: Option<String>,
        #[arg(long, requires = "provider")]
        model: Option<String>,
    },
    /// Inspect a pending run, stage corrections or explicitly skip rows.
    Review {
        project: String,
        run: String,
        /// JSON array of {file, values, skip} decisions. Use - for stdin.
        #[arg(long, requires = "version", conflicts_with = "discard")]
        changes: Option<String>,
        #[arg(long, requires = "version")]
        discard: bool,
        #[arg(long)]
        version: Option<i64>,
        #[arg(long)]
        limit: Option<u64>,
        #[arg(long)]
        offset: Option<u64>,
    },
    /// Apply all reviewed, unskipped changes together.
    Apply {
        project: String,
        run: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        confirm: bool,
    },
    /// Delete a definition and its pending run. Reviewed records are preserved.
    Delete {
        project: String,
        workflow: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        confirm: bool,
    },
}
impl Workflow {
    fn request(&self) -> Result<Value> {
        use Workflow::*;
        Ok(match self {
            List { project } => json!({"action":"workflows","project":project}),
            Save {
                project,
                definition,
                edit,
                version,
            } => {
                json!({"action":"workflow_save","project":project,"definition":input(definition)?,"workflow":edit,"version":version})
            }
            Show { project, workflow } => {
                json!({"action":"workflow_show","project":project,"workflow":workflow})
            }
            Preview {
                project,
                workflow,
                retry_skipped,
                limit,
                offset,
            } => {
                json!({"action":"workflow_preview","project":project,"workflow":workflow,"retrySkipped":retry_skipped,"limit":limit,"offset":offset})
            }
            Run {
                project,
                workflow,
                preview,
                retry_skipped,
                provider,
                model,
            } => {
                let mut p = json!({"action":"workflow_run","project":project,"workflow":workflow,"preview":preview,"retrySkipped":retry_skipped});
                if provider.is_some() {
                    p["op"] = json!("start");
                    p["mode"] = json!("projectWorkflow");
                    p["provider"] = json!(provider);
                    p["model"] = json!(model);
                }
                p
            }
            Review {
                project,
                run,
                changes,
                discard,
                version,
                limit,
                offset,
            } => {
                json!({"action":"workflow_review","project":project,"run":run,"changes":changes.as_deref().map(input).transpose()?,"version":version,"discard":discard,"limit":limit,"offset":offset})
            }
            Apply {
                project,
                run,
                version,
                confirm,
            } => {
                json!({"action":"workflow_apply","project":project,"run":run,"version":version,"confirm":confirm})
            }
            Delete {
                project,
                workflow,
                version,
                confirm,
            } => {
                json!({"action":"workflow_delete","project":project,"workflow":workflow,"version":version,"confirm":confirm})
            }
        })
    }
}

#[derive(Subcommand)]
pub enum Project {
    /// Reuse a reviewed register on new and changed documents.
    #[command(subcommand)]
    Workflow(Workflow),
    /// Inspect a count or sum with included and excluded records (field IDs).
    Calculation {
        project: String,
        #[command(flatten)]
        slice: Slice,
        #[arg(long)]
        value: Option<String>,
        #[arg(long, requires = "category")]
        group: Option<String>,
        #[arg(long, requires = "epoch")]
        project_version: Option<u64>,
        #[arg(long)]
        epoch: Option<u64>,
        #[arg(long, requires = "group")]
        category: Option<String>,
        #[command(flatten)]
        page: EvidencePage,
    },
    /// Show projects and review counts.
    List,
    /// Add a file in place, or copy it into a project folder.
    Add {
        project: String,
        path: PathBuf,
        /// Make a private link regardless of the copy-on-add preference.
        #[arg(long,conflicts_with_all=["copy_to","copy"])]
        link: bool,
        /// Copy into the project's only folder.
        #[arg(long, conflicts_with = "copy_to")]
        copy: bool,
        /// Copy into this exact project folder. Existing files are never replaced.
        #[arg(long)]
        copy_to: Option<PathBuf>,
    },
    /// List local-only references outside the project's indexed folders.
    Links { project: String },
    /// Remove the local reference by file ID without deleting the file.
    Unlink { project: String, file_id: String },
    /// Index one or more approved folders locally.
    Create {
        name: String,
        #[arg(long, required = true)]
        root: Vec<PathBuf>,
        #[arg(long)]
        exclude: Vec<String>,
        /// Comma-separated installed OCR language codes (defaults to workspace setting).
        #[arg(long)]
        languages: Option<String>,
        #[arg(long)]
        wait: bool,
    },
    /// Read current index state, layout, version and pending plan IDs.
    Show { project: String },
    /// Replace name, roots, exclusions or OCR languages using the version from show.
    Configure {
        project: String,
        #[arg(long)]
        version: i64,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        root: Vec<PathBuf>,
        #[arg(long)]
        exclude: Vec<String>,
        #[arg(long, conflicts_with = "exclude")]
        clear_exclusions: bool,
        /// Comma-separated installed OCR language codes.
        #[arg(long)]
        languages: Option<String>,
    },
    /// Rescan changed files, or fully rebuild the local index.
    Index {
        project: String,
        #[arg(long)]
        rebuild: bool,
        #[arg(long)]
        wait: bool,
    },
    /// Stop automatic indexing.
    Pause { project: String },
    /// Resume automatic local indexing.
    Resume {
        project: String,
        #[arg(long)]
        wait: bool,
    },
    /// Remove project metadata, leaving all original files untouched.
    Remove {
        project: String,
        #[arg(long)]
        confirm: bool,
    },
    /// Search all projects or one project offline.
    Search {
        query: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        file: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        offset: Option<u32>,
    },
    /// Inspect a revision-bound line, paragraph, row or page.
    Passage {
        project: String,
        file: String,
        revision: String,
        part: u32,
        #[arg(long)]
        sheet: Option<String>,
    },
    /// Get headings for each worksheet in an indexed table.
    Headers {
        project: String,
        file: String,
        revision: String,
    },
    /// List records and their accepted, proposed, and manually corrected values.
    Records {
        project: String,
        #[command(flatten)]
        slice: Slice,
        #[arg(long)]
        file: Option<String>,
        #[arg(long)]
        review: bool,
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        offset: Option<u32>,
    },
    /// Query approved values from the read-only table data.
    Query {
        project: String,
        sql: String,
        #[arg(long)]
        view: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
    },
    /// Count or sum records grouped by a column ID.
    Chart {
        project: String,
        group: String,
        #[arg(long)]
        value: Option<String>,
        #[arg(long)]
        view: Option<String>,
    },
    /// Update fields, views, blocks, or languages using a JSON object or - for stdin.
    Layout {
        project: String,
        layout: String,
        #[arg(long)]
        version: i64,
    },
    /// Suggest a named view using JSON or - for stdin.
    CreateView { project: String, view: String },
    /// Suggest overview blocks using a JSON array or - for stdin.
    UpdatePage { project: String, blocks: String },
    /// Ask the agent a question scoped to the current project.
    Ask {
        project: String,
        #[arg(required_unless_present = "template")]
        prompt: Option<String>,
        /// Default saved register view for record queries and extraction. Text search covers the project.
        #[arg(long)]
        view: Option<String>,
        #[command(flatten)]
        options: Options,
    },
    /// Propose fields and preview up to three sample documents after approval.
    Extract(Preview),
    /// Include the reviewed register values in the document preview.
    Enrich(Preview),
    /// Inspect a pending view, page or extraction preview.
    Plan { project: String, plan: String },
    /// Run a reviewed extraction plan with checkpoints.
    Run {
        project: String,
        plan: String,
        #[arg(long)]
        confirm: bool,
    },
    /// Accept a page or view, or reject any pending suggestion.
    Decide {
        project: String,
        plan: String,
        #[arg(value_parser=["accept","reject"])]
        decision: String,
    },
    /// Review a JSON array of file/revision entries. For a field include field and run. For bulk review use --epoch.
    Review {
        project: String,
        #[arg(value_parser=["accept","reject","dismiss","forget"])]
        decision: String,
        entries: String,
        #[arg(long)]
        epoch: Option<i64>,
    },
    /// Override a field. Use --reset to restore the reviewed value.
    Manual {
        project: String,
        file: String,
        field: String,
        revision: String,
        #[arg(required_unless_present = "reset")]
        value: Option<String>,
        #[arg(long, conflicts_with = "value")]
        reset: bool,
    },
    /// Inspect register and project change history.
    History {
        project: String,
        #[arg(long)]
        file: Option<String>,
        #[arg(long)]
        field: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        offset: Option<u32>,
    },
    /// Export reviewed register values to a new CSV, TSV or XLSX file.
    Export {
        project: String,
        destination: PathBuf,
        #[command(flatten)]
        slice: Slice,
    },
}
fn input(s: &str) -> Result<Value> {
    if s == "-" {
        Ok(serde_json::from_str(&stdin()?)?)
    } else {
        Ok(serde_json::from_str(s)?)
    }
}
fn folders(roots: &[PathBuf]) -> Result<Vec<PathBuf>> {
    roots.iter().map(|r| absolute(r)).collect()
}
impl Project {
    pub fn wait(&self) -> bool {
        matches!(
            self,
            Self::Index { wait: true, .. }
                | Self::Create { wait: true, .. }
                | Self::Resume { wait: true, .. }
        )
    }
    pub fn request(&self) -> Result<Value> {
        use Project::*;
        let mut p=match self{
            Workflow(command)=>command.request()?,
            Calculation{project,slice,value,group,category,page,project_version,epoch}=>slice.apply(page.apply(json!({"action":"calculation","project":project,"projectVersion":project_version,"epoch":epoch,"value":value,"group":group,"category":category}))),
            List=>json!({"action":"list"}),
            Create{name,root,exclude,languages,..}=>{
                let mut p=json!({"action":"create","roots":folders(root)?,"ignored":exclude,"name":name});
                if let Some(languages)=languages{p["languages"]=json!(languages)}
                p
            }
            Add{project,path,link,copy,copy_to}=>{
                let copy=if *link{Some(false)}else if *copy{Some(true)}else{None};
                json!({"action":"addFile","project":project,"path":file_path(path)?,"copy":copy,
                    "copyTo":copy_to.as_deref().map(file_path).transpose()?})
            }
            Links{project}=>json!({"action":"references","project":project}),
            Unlink{project,file_id}=>json!({"action":"unlinkFile","project":project,"fileId":file_id}),
            Show{project}=>json!({"action":"get","project":project}),
            Configure{project,version,name,root,exclude,clear_exclusions,languages}=>{
                let mut p=json!({"action":"configure","project":project,"version":version,"name":name});
                if !root.is_empty(){p["roots"]=json!(folders(root)?)}
                if *clear_exclusions||!exclude.is_empty(){p["ignored"]=json!(exclude)}
                if let Some(languages)=languages{p["languages"]=json!(languages)}
                p
            }
            Index{project,rebuild,..}=>json!({"action":"index","project":project,"rebuild":rebuild}),
            Pause{project}=>json!({"action":"pause","project":project}),
            Resume{project,..}=>json!({"action":"resume","project":project}),
            Remove{project,confirm}=>json!({"action":"remove","project":project,"confirm":confirm}),
            Search{query,project,kind,file,limit,offset}=>json!({"action":"search","project":project,"query":query,"kind":kind,"file":file,"limit":limit,"offset":offset}),
            Passage{project,file,revision,part,sheet}=>json!({"action":"passage","project":project,"file":file,"revision":revision,"part":part,"sheet":sheet}),
            Headers{project,file,revision}=>json!({"action":"headers","project":project,"file":file,"revision":revision}),
            Records{project,slice,file,review,status,limit,offset}=>slice.apply(json!({"action":"records","project":project,"file":file,"review":review,"status":status,"limit":limit,"offset":offset})),
            Chart{project,group,value,view}=>json!({"action":"chart","project":project,"group":group,"value":value,"view":view}),
            Query{project,sql,view,limit}=>json!({"action":"query","project":project,"sql":sql,"view":view,"limit":limit}),
            Layout{project,layout,version}=>{
                let data=input(layout)?;
                let mut p=json!({"action":"layout","project":project,"version":version});
                for (k,v) in data.as_object().context("Expected a layout object")?{
                    ensure!(matches!(k.as_str(),"fields"|"views"|"blocks"|"languages"),"Unknown layout property {k}");
                    p[k]=v.clone();
                }
                p
            }
            CreateView{project,view}=>json!({"action":"createView","project":project,"view":input(view)?}),
            UpdatePage{project,blocks}=>json!({"action":"updatePage","project":project,"blocks":input(blocks)?}),
            Ask{project,prompt,options,view}=>options.add(json!({"mode":"projectChat","project":project,"prompt":prompt,"view":view})),
            Extract(v)|Enrich(v)=>{
                let mode=if matches!(self,Enrich(_)){"projectEnrich"}else{"projectExtract"};
                v.options.add(v.slice.apply(json!({"mode":mode,"project":v.project,"prompt":v.prompt,
                    "fields":v.fields.as_deref().map(input).transpose()?,"files":if v.file.is_empty(){None}else{Some(&v.file)},"changedOnly":v.changed_only})))
            }
            Plan{project,plan}=>json!({"action":"plan","project":project,"plan":plan}),
            Run{project,plan,confirm}=>json!({"op":"start","mode":"projectBatch","project":project,"plan":plan,"confirmed":confirm}),
            Decide{project,plan,decision}=>json!({"action":"decide","project":project,"plan":plan,"allow":decision=="accept"}),
            Review{project,decision,entries,epoch}=>json!({"action":"review","project":project,"entries":input(entries)?,"decision":decision,"epoch":epoch}),
            Manual{project,file,field,revision,value,reset}=>json!({"action":"manual","project":project,"file":file,"field":field,"revision":revision,"value":value,"reset":reset}),
            History{project,file,field,limit,offset}=>json!({"action":"history","project":project,"file":file,"field":field,"limit":limit,"offset":offset}),
            Export{project,destination,slice}=>slice.apply(json!({"action":"export","project":project,"destination":absolute(destination)?})),
        };
        if p["op"].is_null() {
            p["op"] = json!("project")
        }
        Ok(p)
    }
}
pub async fn wait(mut status: Value) -> Result<Value> {
    let project = required(&status, "id")?.to_string();
    while matches!(status["state"].as_str(), Some("queued" | "indexing")) {
        tokio::select! {
            _=tokio::signal::ctrl_c()=>bail!("Cancelled waiting for the index. Indexing continues in the background."),
            _=tokio::time::sleep(Duration::from_millis(150))=>()
        }
        status = call(json!({"op":"project","action":"info","project":project})).await?;
    }
    ensure!(
        status["state"] != "error",
        "{}",
        status["message"].as_str().unwrap_or("Index failed")
    );
    call(json!({"op":"project","action":"get","project":project})).await
}
