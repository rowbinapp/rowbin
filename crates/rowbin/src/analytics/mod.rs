//! Disposable analytical queries. The broker owns permissions, revisions,
//! file descriptors and publication. Only the worker links queries to DuckDB.
mod engine;
mod input;
mod plot;
mod sql;
mod worker;

use crate::store::{self, Snapshot, Store, required};
use anyhow::{Context, Result, ensure};
pub(crate) use input::Dataset;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs::File, os::fd::AsRawFd, path::Path, sync::Mutex};
use tokio_util::sync::CancellationToken;
pub use worker::main;
pub(crate) const READ_ONLY: &str = "Datasets are read-only. Export a new CSV to work with a copy.";

#[derive(Serialize, Deserialize, Clone)]
struct Schema {
    columns: Vec<String>,
    types: Vec<String>,
    rows: u64,
}

#[derive(Serialize, Deserialize)]
struct CsvLayout {
    sep: u8,
    rows: usize,
    width: usize,
}
#[derive(Serialize, Deserialize)]
struct Source {
    fd: i32,
    csv: Option<CsvLayout>,
    schema: Option<Schema>,
}
#[derive(Serialize, Deserialize)]
struct Request {
    sources: Vec<Source>,
    action: Action,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct View {
    search: String,
    sort: Option<String>,
    descending: bool,
}

#[derive(Serialize, Deserialize)]
enum Projection {
    Sql(String),
    View(View),
}

#[derive(Serialize, Deserialize)]
enum Action {
    Inspect {
        view: View,
        offset: u64,
        column_offset: usize,
        limit: usize,
        stats: Option<String>,
    },
    Query {
        projection: Projection,
        limit: usize,
        export: Option<i32>,
    },
    Calculation(Value),
    Chart {
        spec: Value,
        search: String,
    },
}

// A small, revision-keyed cache avoids repeating CSV type inference on page
// changes. Only column names, types and counts are retained, never data rows.
static SCHEMAS: Mutex<Vec<(String, Schema)>> = Mutex::new(Vec::new());

fn run(
    snapshots: &[&Snapshot],
    action: Action,
    export: Option<&File>,
    stop: &CancellationToken,
) -> Result<Value> {
    let mut inputs = vec![];
    let mut sources = vec![];
    for s in snapshots {
        ensure!(
            matches!(s.kind, "csv" | "parquet"),
            "Join datasets with CSV, TSV or Parquet sources only"
        );
        ensure!(!s.conflict, "Resolve conflicts in the working copy first");
        let (file, csv) = input::prepare(s, stop)?;
        let schema = SCHEMAS
            .lock()
            .unwrap()
            .iter()
            .find(|(key, _)| key == &s.rev && csv.is_some())
            .map(|(_, schema)| schema.clone());
        sources.push(Source {
            fd: file.as_raw_fd(),
            csv,
            schema,
        });
        inputs.push(file);
    }
    let mut fds: Vec<_> = inputs.iter().map(AsRawFd::as_raw_fd).collect();
    if let Some(file) = export {
        fds.push(file.as_raw_fd());
    }
    let mut out = worker::invoke(Request { sources, action }, fds, stop)?;
    for (i, s) in snapshots.iter().enumerate() {
        if let Some(d) = &s.dataset {
            d.verify(&s.path)?;
        }
        let info = &mut out["sources"][i];
        if s.kind == "csv" {
            let schema: Schema = serde_json::from_value(info.clone())?;
            let mut cache = SCHEMAS.lock().unwrap();
            if !cache.iter().any(|(rev, _)| rev == &s.rev) {
                if cache.len() >= 32 {
                    cache.remove(0);
                }
                cache.push((s.rev.clone(), schema));
            }
        }
        info["alias"] = json!(sql::alias(i));
        info["revision"] = json!(s.rev);
        info["file"] = json!(s.path.file_name().map(|s| s.to_string_lossy()));
        info["kind"] = json!(s.kind);
    }
    out["engine"] = json!("duckdb");
    out["readOnly"] = json!(true);
    Ok(out)
}

fn validate(s: &Snapshot, options: &Value) -> Result<()> {
    ensure!(
        options["revision"].is_null() || options["revision"] == s.rev,
        "Source changed. Reopen the dataset."
    );
    ensure!(
        options["range"].is_null() && options["sheet"].is_null() && options["selection"].is_null(),
        "For datasets use SQL WHERE on _row or column values instead of cell ranges"
    );
    Ok(())
}

pub(crate) fn inspect(s: &Snapshot, p: &Value, stop: &CancellationToken) -> Result<Value> {
    validate(s, p)?;
    let action = Action::Inspect {
        view: View {
            search: p["search"].as_str().unwrap_or("").to_string(),
            sort: p["sort"].as_str().map(String::from),
            descending: p["descending"] == true,
        },
        offset: p["offset"].as_u64().unwrap_or(0),
        column_offset: p["columnOffset"].as_u64().unwrap_or(0) as usize,
        limit: p["limit"].as_u64().unwrap_or(80).clamp(1, 500) as usize,
        stats: p["stats"].as_str().map(String::from),
    };
    let mut out = run(&[s], action, None, stop)?;
    let schema = out.as_object_mut().unwrap().remove("sources").unwrap()[0].clone();
    out["schema"] = schema;
    Ok(out)
}

pub(crate) fn chart(
    s: &Snapshot,
    spec: &Value,
    search: &str,
    stop: &CancellationToken,
) -> Result<Value> {
    run(
        &[s],
        Action::Chart {
            spec: spec.clone(),
            search: search.to_owned(),
        },
        None,
        stop,
    )
}

pub(crate) fn query(
    store: &Store,
    p: &Value,
    files: &[Value],
    stop: &CancellationToken,
) -> Result<Value> {
    ensure!(
        p["selectFor"].is_null() && p["proposalId"].is_null(),
        "Datasets do not support enrichment selections or proposal previews"
    );
    let projection = if p["view"].is_null() {
        let sql = required(p, "sql")?;
        ensure!(sql.len() <= 32768, "Use a shorter SELECT statement");
        Projection::Sql(sql.to_owned())
    } else {
        ensure!(
            p["op"] == "datasetExport"
                && files.len() == 1
                && p["sql"].is_null()
                && p["view"].is_object(),
            "Export one dataset view or a SQL query"
        );
        Projection::View(serde_json::from_value(p["view"].clone())?)
    };
    let limit = p["limit"].as_u64().unwrap_or(200).clamp(1, 10000) as usize;
    let mut snapshots = vec![];
    for f in files {
        let path = store::request_path(f)?;
        let snap = store.read_source(&path, stop, true)?;
        validate(&snap, f)?;
        ensure!(
            matches!(snap.kind, "csv" | "parquet"),
            "Join datasets with CSV, TSV or Parquet sources only"
        );
        snapshots.push(snap);
    }
    // No MCP, agent or SQL parameter can turn a read into a disk export.
    let dest = if p["op"] == "datasetExport" {
        ensure!(
            p["root"].is_null()
                && p["origin"].is_null()
                && p["share"].is_null()
                && files.iter().all(|f| f["root"].is_null()),
            "Export requires a local destination"
        );
        let path = store::canonical(Path::new(required(p, "to")?))?;
        ensure!(
            path.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("csv")),
            "Choose a .csv file"
        );
        ensure!(
            !path.try_exists()? && !path.is_symlink(),
            "Choose a new file. Export never replaces an existing file."
        );
        let temp = tempfile::NamedTempFile::new_in(path.parent().context("Missing destination")?)?;
        Some((temp, path))
    } else {
        None
    };
    let export = dest.as_ref().map(|(temp, _)| temp.as_file());
    let action = Action::Query {
        projection,
        limit,
        export: export.map(AsRawFd::as_raw_fd),
    };
    let mut out = run(&snapshots.iter().collect::<Vec<_>>(), action, export, stop)?;
    for (s, f) in snapshots.iter().zip(files) {
        ensure!(
            store::request_path(f)? == s.path
                && store.read_source(&s.path, stop, true)?.rev == s.rev,
            "Source changed. Run the query again."
        );
    }
    if let Some((temp, path)) = dest {
        ensure!(!stop.is_cancelled(), "Cancelled");
        temp.as_file().sync_all()?;
        let db = store.db()?;
        ensure!(
            !store::has_working_copy(&db, &path)?,
            "A working copy exists here. Choose a new destination."
        );
        temp.persist_noclobber(&path)?;
        out["path"] = json!(path);
    } else {
        out["resultHash"] = json!(store::hash(&serde_json::to_vec(&(
            &out["columns"],
            &out["rows"]
        ))?));
    }
    if p["sql"].is_string() {
        out["sql"] = p["sql"].clone();
    }
    Ok(out)
}

pub(crate) fn calculation(s: &Snapshot, p: &Value, stop: &CancellationToken) -> Result<Value> {
    validate(s, p)?;
    let mut options = json!({});
    for key in [
        "sum", "search", "group", "category", "blank", "section", "offset", "limit",
    ] {
        options[key] = p[key].clone();
    }
    let mut out = run(&[s], Action::Calculation(options), None, stop)?;
    out.as_object_mut().unwrap().remove("sources");
    Ok(out)
}
