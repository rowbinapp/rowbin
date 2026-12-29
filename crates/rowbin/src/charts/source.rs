use super::*;
use crate::{builtin, formats::table, projects, query, store};
use calc::Data;
use std::path::PathBuf;

pub(super) enum Input {
    Table(Data),
    Dataset(Box<store::Snapshot>, String),
}
impl Input {
    pub(super) fn plot(&self, spec: &Value, stop: &CancellationToken) -> Result<Value> {
        match self {
            Self::Table(t) => t.plot(spec),
            Self::Dataset(s, search) => {
                let mut summary = crate::analytics::chart(s, spec, search, stop)?;
                let table = Data {
                    columns: serde_json::from_value(summary["keys"].take())?,
                    rows: serde_json::from_value(summary["rows"].take())?,
                };
                let mut out = table.plot_rows(&summary["spec"], true)?;
                out["groups"] = summary["groups"].take();
                out["columns"] = summary["sources"][0]["columns"].take();
                out["numeric"] = summary["numeric"].take();
                out["data"]["inputRows"] = summary["total"].take();
                Ok(out)
            }
        }
    }
}

fn file_path(store: &Store, p: &Value, s: &Value) -> Result<PathBuf> {
    let path = if let Some(id) = s["fileId"].as_str() {
        links::path(store, id)?
    } else {
        store::request_path(s)?
    };
    links::file_access(store, p, &path)?;
    Ok(path)
}
fn clean_file(
    store: &Store,
    p: &Value,
    s: &Value,
    refresh: bool,
    stop: &CancellationToken,
) -> Result<(Value, store::Snapshot)> {
    let path = file_path(store, p, s)?;
    let snap = store.read_source(&path, stop, s["engine"] == "duckdb")?;
    ensure!(
        !snap.conflict,
        "Resolve conflicts in the source before charting"
    );
    ensure!(
        refresh || s["revision"].is_null() || s["revision"] == snap.rev,
        "Source changed. Preview the current data again."
    );
    let mut out = json!({"path":path,"fileId":links::document(store,&path)?,"revision":snap.rev,
        "name":path.file_name().unwrap().to_string_lossy(),"kind":snap.kind});
    for key in ["sheet", "range", "languages", "selection"] {
        if !s[key].is_null() {
            out[key] = json!(required(s, key)?);
        }
    }
    ensure!(
        out["sheet"].is_null() || snap.kind == "xlsx",
        "Only workbooks have sheets"
    );
    if let Some(text) = out["selection"].as_str() {
        ensure!(p["origin"].is_null(), "MCP requires a range");
        if let Some(pdf) = &snap.pdf {
            let n = *pdf.range(s)?.start();
            let page = pdf.page(n, &json!({"languages":s["languages"]}), stop)?;
            ensure!(page.text.contains(text), "Selection changed");
        } else {
            ensure!(matches!(snap.kind, "md" | "docx" | "txt"), "Choose cells");
            crate::sharing::task::locate_text(&snap, s, text, &mut json!({}))?;
            for key in ["line", "character"] {
                out[key] = s[key].clone();
            }
        }
    }
    if let Some(sheet) = out["sheet"].as_str() {
        ensure!(!sheet.trim().is_empty(), "Choose a sheet");
    }
    Ok((out, snap))
}
fn result(r: Value, s: &Value, source: &mut Value, refresh: bool) -> Result<Data> {
    ensure!(
        r["truncated"] != true,
        "SQL results were truncated. Filter or aggregate the query before charting."
    );
    let digest = required(&r, "resultHash")?;
    source["engine"] = r["engine"].clone();
    ensure!(
        refresh || s["resultHash"].is_null() || s["resultHash"] == digest,
        "SQL result changed. Run the query again."
    );
    source["resultHash"] = json!(digest);
    let mut r = r;
    Ok(Data {
        columns: serde_json::from_value(r["columns"].take())?,
        rows: serde_json::from_value(r["rows"].take())?,
    })
}
fn sql_args(s: &Value) -> Result<Value> {
    let limit = s["limit"].as_u64().unwrap_or(10000);
    ensure!(
        (1..=10000).contains(&limit),
        "Choose an SQL limit from 1 to 10,000"
    );
    Ok(json!({"sql":required(s,"sql")?,"limit":limit}))
}

// A human can review the output of a shared job locally. Reconstruct its
// original binding from the stored request, never from supplied chart fields.
fn enrichment_scope(store: &Store, p: &Value, proposal: &Value) -> Result<(Value, Value)> {
    if proposal.is_null() {
        return Ok((links::owner(p), Value::Null));
    }
    let (job, raw): (String, String) = store
        .db()?
        .query_row(
            "SELECT j.id,j.request FROM proposals a JOIN jobs j ON j.id=a.job
         WHERE a.id=? AND a.status='pending'",
            [proposal.as_str().context("Invalid proposalId")?],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("Pending enrichment not found")?;
    let req: Value = serde_json::from_str(&raw)?;
    let scope = links::owner(&req);
    if p["origin"].is_string() {
        ensure!(links::owner(p) == scope, "Proposal outside this workspace");
    }
    links::check_scope(store, &scope)?;
    let owner = if req["mode"] == "ask" {
        json!(job)
    } else {
        Value::Null
    };
    Ok((scope, owner))
}

pub(super) fn read(
    store: &Store,
    p: &Value,
    s: &Value,
    refresh: bool,
    stop: &CancellationToken,
) -> Result<(Value, Input)> {
    ensure!(s.is_object(), "Choose a chart source");
    ensure!(
        s["sql"].is_null() || s["sql"].is_string(),
        "Enter a SQL query"
    );
    let query = s["sql"].is_string();
    ensure!(
        s["search"].is_null() || (s["search"].is_string() && !query && s["project"].is_null()),
        "Use SQL WHERE for a query or project chart"
    );
    if !s["project"].is_null() {
        let id = required(s, "project")?;
        ensure!(
            s["path"].is_null() && s["sources"].is_null() && s["proposalId"].is_null(),
            "Choose a register or files"
        );
        links::project_access(store, p, id)?;
        let mut src = projects::chart_source(store, s, refresh)?;
        let data = if query {
            let sql = sql_args(s)?;
            src["sql"] = sql["sql"].clone();
            src["limit"] = sql["limit"].clone();
            let r = query::project(store, &src, stop)?;
            result(r, s, &mut src, refresh)?
        } else {
            let (columns, rows) = projects::table(store, &src)?;
            Data { columns, rows }
        };
        projects::check_access(store, &src)?;
        return Ok((src, Input::Table(data)));
    }
    let proposal = &s["proposalId"];
    let (scope, owner) = enrichment_scope(store, p, proposal)?;
    let p = &scope;
    if query {
        let mut src = sql_args(s)?;
        let mut args = src.clone();
        let input = if s["sources"].is_null() {
            std::slice::from_ref(s)
        } else {
            s["sources"]
                .as_array()
                .context("Select the query sources")?
                .as_slice()
        };
        ensure!(
            (1..=12).contains(&input.len()),
            "Choose one to twelve sources"
        );
        let mut files = vec![];
        let mut query_files = vec![];
        for file in input {
            let (meta, _) = clean_file(store, p, file, refresh, stop)?;
            files.push(meta.clone());
            let mut q = meta;
            q["root"] = p["origin"].clone();
            q["share"] = p["share"].clone();
            query_files.push(q);
        }
        args["sources"] = json!(query_files);
        args["engine"] = s["engine"].clone();
        args["proposalId"] = proposal.clone();
        args["previewOwner"] = owner;
        src["proposalId"] = proposal.clone();
        src["sources"] = json!(files);
        src["name"] = json!("SQL result");
        let r = query::run_with(store, &args, stop)?;
        let data = result(r, s, &mut src, refresh)?;
        return Ok((src, Input::Table(data)));
    }
    ensure!(s["sources"].is_null(), "Multiple files require a SQL query");
    let (mut src, snap) = clean_file(store, p, s, refresh, stop)?;
    if snap.dataset.is_some() || s["engine"] == "duckdb" {
        ensure!(
            matches!(snap.kind, "csv" | "parquet")
                && s["engine"] != "sqlite"
                && proposal.is_null()
                && src["range"].is_null()
                && s["header"] != false,
            "Use dataset headers and SQL for custom ranges"
        );
        let search = s["search"].as_str().unwrap_or("").to_owned();
        src["search"] = json!(search);
        src["engine"] = json!("duckdb");
        return Ok((src, Input::Dataset(Box::new(snap), search)));
    }
    ensure!(
        s["search"].is_null(),
        "Use a dataset or SQL WHERE to filter a chart"
    );
    ensure!(
        matches!(snap.kind, "csv" | "xlsx"),
        "Choose a table or SQL result"
    );
    let mut table = table::read(snap.kind, &snap.bytes, &src)?;
    let header = s["header"] != false;
    if let Some(preview) = builtin::Preview::load(store, proposal)? {
        let mut input = src.clone();
        input["root"] = p["origin"].clone();
        input["share"] = p["share"].clone();
        ensure!(
            header && preview.binding == builtin::binding(&snap, &input, &table.sheet, &owner),
            "Proposal changed or outside this selection"
        );
        preview.add(&mut table)?;
        src["proposalId"] = proposal.clone();
    }
    if snap.kind == "xlsx" {
        src["sheet"] = json!(table.sheet);
    }
    src["header"] = json!(header);
    src["firstRow"] = json!(table.first_row + usize::from(header));
    src["firstColumn"] = json!(table.first_col);
    let n = table.rows.iter().map(Vec::len).max().unwrap_or_default();
    ensure!(n > 0 && n <= 1000, "Choose a range with 1 to 1,000 columns");
    if src["range"].is_null() && snap.kind == "xlsx" {
        use betteroffice_xlsx::CellRef;
        src["usedRange"] = json!(format!(
            "A1:{}",
            CellRef::new((table.rows.len() - 1) as u32, (n - 1) as u32).to_a1()
        ));
    }
    let mut rows = table.rows.into_iter();
    let mut columns = if header {
        rows.next().unwrap_or_default()
    } else {
        vec![]
    };
    columns.resize(n, String::new());
    let mut seen = std::collections::HashSet::new();
    for (i, c) in columns.iter_mut().enumerate() {
        let base = if c.trim().is_empty() {
            format!("Column {}", i + 1)
        } else {
            c.trim().to_owned()
        };
        let mut k = 1;
        *c = base.clone();
        while !seen.insert(c.to_lowercase()) {
            k += 1;
            *c = format!("{base}_{k}");
        }
    }
    let rows = rows
        .map(|r| r.into_iter().map(Value::from).collect())
        .collect();
    Ok((src, Input::Table(Data { columns, rows })))
}

pub(super) fn accessible(store: &Store, p: &Value, source: &Value) -> Result<()> {
    if let Some(id) = source["project"].as_str() {
        return links::project_access(store, p, id);
    }
    for f in source["sources"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(source))
    {
        file_path(store, p, f)?;
    }
    Ok(())
}

pub(super) fn verify(store: &Store, source: &Value) -> Result<()> {
    if source["project"].is_string() {
        return projects::chart_source(store, source, false).map(|_| ());
    }
    if !source["proposalId"].is_null() {
        enrichment_scope(store, &Value::Null, &source["proposalId"])?;
        builtin::Preview::load(store, &source["proposalId"])?;
    }
    for f in source["sources"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(source))
    {
        let path = links::path(store, required(f, "fileId")?)?;
        ensure!(store::canonical(&path)? == path, "File moved");
        let snap = store.snapshot(&path)?;
        ensure!(
            !snap.conflict && snap.rev == f["revision"],
            "Source changed. Refresh before saving."
        );
    }
    Ok(())
}

pub(super) fn hydrate(store: &Store, source: &mut Value) {
    let load = |f: &mut Value| {
        if let Some(id) = f["fileId"].as_str() {
            if let Ok(path) = links::path(store, id) {
                f["name"] = json!(path.file_name().unwrap().to_string_lossy());
                f["path"] = json!(path);
            } else {
                f["path"] = Value::Null;
            }
        }
    };
    if let Some(files) = source["sources"].as_array_mut() {
        files.iter_mut().for_each(load);
    } else {
        load(source);
    }
}
