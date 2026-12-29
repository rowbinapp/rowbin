//! Local authority. The same broker validates chart sources and versions for all clients.
use super::*;

#[derive(Args)]
pub struct Link {
    /// Local file. Other targets use --chart, --project, --review or --activity.
    path: Option<PathBuf>,
    #[arg(long)]
    sheet: Option<String>,
    #[arg(long)]
    range: Option<String>,
    #[arg(long)]
    line: Option<u32>,
    #[arg(long)]
    paragraph: Option<u32>,
    #[arg(long)]
    page: Option<u32>,
    #[arg(long)]
    chart: Option<String>,
    #[arg(long)]
    review: Option<String>,
    #[arg(long)]
    project: Option<String>,
    #[arg(long)]
    view: Option<String>,
    #[arg(long)]
    activity: Option<String>,
    /// Inspect a bookmark in this profile without opening the application.
    #[arg(long)]
    resolve: Option<String>,
}
impl Link {
    pub fn request(&self) -> Result<Value> {
        let targets = [
            ("chart", &self.chart),
            ("activity", &self.activity),
            ("review", &self.review),
            ("resolve", &self.resolve),
        ];
        let other: Vec<_> = targets
            .into_iter()
            .filter_map(|(k, v)| v.as_ref().map(|v| (k, v)))
            .collect();
        ensure!(
            other.len()
                + usize::from(self.path.is_some())
                + usize::from(self.project.is_some() && self.review.is_none())
                == 1,
            "Choose one link target"
        );
        ensure!(
            self.view.is_none() || (self.project.is_some() && self.review.is_none()),
            "Select a project view"
        );
        let loc = [
            self.line.is_some(),
            self.page.is_some(),
            self.paragraph.is_some(),
            self.range.is_some(),
        ]
        .into_iter()
        .filter(|flag| *flag)
        .count();
        ensure!(loc <= 1, "Choose a single position");
        if let Some(path) = &self.path {
            return Ok(
                json!({"op":"link","kind":"file","path":absolute(path)?,"range":self.range,"sheet":self.sheet,"line":self.line,"page":self.page,"paragraph":self.paragraph}),
            );
        }
        ensure!(
            loc == 0 && self.sheet.is_none(),
            "Choose a file for this position"
        );
        if let Some((kind, id)) = other.first() {
            if *kind == "resolve" {
                return Ok(json!({"op":"resolveLink","url":id}));
            }
            return Ok(json!({"op":"link","kind":kind,"id":id,"project":self.project}));
        }
        Ok(json!({"op":"link","kind":"project","id":self.project,"view":self.view}))
    }
}

#[derive(Args)]
pub struct ChartSource {
    /// Repeat for SQL joins over data, data2, ...
    #[arg(long, required_unless_present = "project", conflicts_with = "project")]
    file: Vec<PathBuf>,
    #[arg(long, requires = "file")]
    sheet: Option<String>,
    #[arg(long, requires = "file")]
    range: Option<String>,
    #[arg(long, requires = "file")]
    revision: Option<String>,
    #[arg(long, requires = "file")]
    proposal_id: Option<String>,
    #[arg(long,requires="file",conflicts_with_all=["sql","proposal_id"])]
    no_header: bool,
    #[arg(long)]
    project: Option<String>,
    #[arg(long, requires = "project")]
    view: Option<String>,
    /// A read-only query. Truncated results cannot be charted.
    #[arg(long)]
    sql: Option<String>,
    #[arg(long, requires = "sql")]
    limit: Option<u32>,
}
impl ChartSource {
    fn params(&self) -> Result<Value> {
        let mut s = if let Some(id) = &self.project {
            json!({"project":id,"view":self.view})
        } else {
            let mut sources = sources(&self.file, &self.sheet, &self.range)?;
            ensure!(
                !sources.is_empty() && (sources.len() == 1 || self.sql.is_some()),
                "Choose one table or supply --sql"
            );
            sources[0]["revision"] = json!(self.revision);
            if self.sql.is_some() {
                json!({"sources":sources})
            } else {
                let mut file = sources.remove(0);
                file["header"] = json!(!self.no_header);
                file
            }
        };
        s["proposalId"] = json!(self.proposal_id);
        s["sql"] = json!(self.sql);
        s["limit"] = json!(self.limit);
        Ok(s)
    }
}
#[derive(Args)]
pub struct Style {
    #[arg(long="type", value_parser=["column","bar","line","pie"])]
    kind: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long)]
    x: Option<String>,
    /// Repeat to plot multiple series.
    #[arg(long)]
    y: Vec<String>,
    #[arg(long,value_parser=["none","count","sum","average","min","max"])]
    aggregation: Option<String>,
    #[arg(long,value_parser=["source","label","valueAsc","valueDesc"])]
    sort: Option<String>,
    #[arg(long)]
    x_title: Option<String>,
    #[arg(long)]
    y_title: Option<String>,
}
impl Style {
    fn params(&self) -> Value {
        let mut s = json!({"type":self.kind,"title":self.title,"x":self.x,"aggregation":self.aggregation,"sort":self.sort,"xTitle":self.x_title,"yTitle":self.y_title});
        s.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        if !self.y.is_empty() {
            s["y"] = json!(self.y);
        }
        s
    }
}
#[derive(Args)]
pub struct Plot {
    #[command(flatten)]
    source: ChartSource,
    #[command(flatten)]
    style: Style,
}
#[derive(Args)]
pub struct Existing {
    id: String,
    /// Current chart version from show or list.
    #[arg(long)]
    version: i64,
}
impl Existing {
    fn params(&self, action: &str) -> Value {
        json!({"action":action,"id":self.id,"version":self.version})
    }
}
#[derive(Subcommand)]
pub enum Chart {
    /// Inspect the source rows of a saved or draft count or sum.
    Calculation {
        #[command(flatten)]
        chart: Existing,
        #[arg(long)]
        category: String,
        #[arg(long)]
        series: Option<String>,
        #[command(flatten)]
        page: EvidencePage,
    },
    /// Compute data without saving a chart.
    Preview(Plot),
    /// Save a chart to the local library.
    Create(Plot),
    List {
        #[arg(long,value_parser=["draft","saved"])]
        status: Option<String>,
    },
    Show {
        id: String,
    },
    /// Change settings against the same source revision.
    Update {
        #[command(flatten)]
        chart: Existing,
        #[command(flatten)]
        style: Style,
    },
    /// Preview current data. Repeat with --version and --confirm <previewToken> to save that exact result.
    Refresh {
        id: String,
        #[arg(long)]
        version: Option<i64>,
        #[arg(long, requires = "version")]
        confirm: Option<String>,
    },
    Rename {
        #[command(flatten)]
        chart: Existing,
        title: String,
    },
    Duplicate(Existing),
    /// Save a reviewed agent draft.
    Accept {
        #[command(flatten)]
        chart: Existing,
        #[arg(long)]
        as_new: bool,
    },
    Dismiss(Existing),
    Delete(Existing),
    /// Write a new image, leaving any existing file intact.
    Export {
        id: String,
        #[arg(long, alias = "to")]
        output: PathBuf,
        #[arg(long,value_parser=["png","svg"])]
        format: Option<String>,
    },
}
impl Chart {
    pub async fn request(&self) -> Result<Value> {
        let mut p = match self {
            Self::Preview(a) | Self::Create(a) => {
                json!({"action":if matches!(self,Self::Preview(_)){"preview"}else{"create"},"source":a.source.params()?,"spec":a.style.params()})
            }
            Self::Calculation {
                chart,
                category,
                series,
                page,
            } => {
                let mut v = page.apply(chart.params("calculation"));
                v["category"] = json!(category);
                v["series"] = json!(series);
                v
            }
            Self::List { status } => json!({"action":"list","status":status}),
            Self::Show { id } => json!({"action":"get","id":id}),
            Self::Update { chart, style } => {
                let mut p = chart.params("update");
                p["spec"] = style.params();
                p
            }
            Self::Refresh {
                id,
                version,
                confirm,
            } => {
                let version = if let Some(n) = version {
                    json!(n)
                } else {
                    call(json!({"op":"chart","action":"get","id":id})).await?["version"].clone()
                };
                let mut v =
                    call(json!({"op":"chart","action":"refresh","id":id,"version":version}))
                        .await?;
                v.as_object_mut().unwrap().remove("svg");
                v["version"] = version.clone();
                v["id"] = json!(id);
                let token = rowbin::store::hash(&serde_json::to_vec(&v)?);
                if let Some(proof) = confirm {
                    ensure!(
                        proof == &token,
                        "Data or version changed. Review a new preview before confirming."
                    );
                    json!({"action":"update","id":id,"version":version,"source":v["source"],"spec":v["spec"]})
                } else {
                    v["previewToken"] = json!(token);
                    return Ok(v);
                }
            }
            Self::Rename { chart, title } => {
                let mut p = chart.params("rename");
                p["title"] = json!(title);
                p
            }
            Self::Duplicate(chart) => chart.params("duplicate"),
            Self::Accept { chart, as_new } => {
                let mut p = chart.params("accept");
                p["asNew"] = json!(as_new);
                p
            }
            Self::Dismiss(chart) => chart.params("dismiss"),
            Self::Delete(chart) => chart.params("delete"),
            Self::Export { id, output, format } => {
                let ext = output
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default()
                    .to_lowercase();
                json!({"action":"export","id":id,"destination":absolute(output)?,"format":format.as_ref().unwrap_or(&ext)})
            }
        };
        p["op"] = json!("chart");
        let mut result = call(p).await?;
        if let Some(o) = result.as_object_mut() {
            o.remove("svg");
        }
        Ok(result)
    }
}
