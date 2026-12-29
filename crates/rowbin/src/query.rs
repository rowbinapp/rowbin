//! SQL runs only against a projection of selected files. No state database is attached.
use crate::{
    builtin,
    formats::{self, table},
    store::{Snapshot, Store, required},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{
    Connection,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

fn ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}
fn guess(s: &str) -> SqlValue {
    if s.is_empty() {
        return SqlValue::Null;
    }
    let unsigned = s.trim_start_matches('-');
    if !(unsigned.starts_with('0') && unsigned.len() > 1 && !unsigned.starts_with("0.")) {
        if let Ok(n) = s.parse::<i64>() {
            return SqlValue::Integer(n);
        }
        if let Ok(n) = s.parse::<f64>()
            && n.is_finite()
        {
            return SqlValue::Real(n);
        }
    }
    SqlValue::Text(s.into())
}
pub(crate) fn normalize_headers(headers: &mut Vec<String>, n: usize) {
    headers.resize(n, String::new());
    let mut used = std::collections::HashSet::from(["_row".to_string()]);
    let mut suffixes = std::collections::HashMap::new();
    for (i, h) in headers.iter_mut().enumerate() {
        let base = if h.trim().is_empty() {
            format!("column_{}", i + 1)
        } else {
            h.trim().to_string()
        };
        let mut key = base.clone();
        while !used.insert(key.to_lowercase()) {
            let suffix = suffixes.entry(base.to_lowercase()).or_insert(2);
            key = format!("{base}_{suffix}");
            *suffix += 1;
        }
        *h = key;
    }
}
fn load(
    db: &mut Connection,
    source: &Snapshot,
    options: &Value,
    name: &str,
    prepared: Option<table::Table>,
) -> Result<Value> {
    let (mut headers, rows, start) = if matches!(source.kind, "csv" | "xlsx") {
        let t = prepared.context("Missing table projection")?;
        let mut rows = t.rows.into_iter();
        let headers = rows.next().unwrap_or_default();
        (headers, rows.collect::<Vec<_>>(), t.first_row + 2)
    } else {
        let mut rows = vec![];
        let mut start = 1;
        formats::sections::visit(source.kind, &source.bytes, options, |number, text| {
            if rows.is_empty() {
                start = number;
            }
            rows.push(vec![text.to_owned()]);
        })?;
        (vec!["content".into()], rows, start)
    };
    let n = headers
        .len()
        .max(rows.iter().map(|r| r.len()).max().unwrap_or_default());
    ensure!(n > 0 && n <= 1000, "Select a range with 1 to 1,000 columns");
    normalize_headers(&mut headers, n);
    let columns = headers
        .iter()
        .map(|h| ident(h))
        .collect::<Vec<_>>()
        .join(",");
    db.execute(
        &format!("CREATE TABLE {name} (_row INTEGER PRIMARY KEY, {columns})"),
        [],
    )?;
    let tx = db.transaction()?;
    {
        let marks = vec!["?"; n + 1].join(",");
        let mut insert = tx.prepare(&format!("INSERT INTO {name} VALUES({marks})"))?;
        for (i, row) in rows.iter().enumerate() {
            let cells = (0..n).map(|c| row.get(c).map(|x| guess(x)).unwrap_or(SqlValue::Null));
            insert.execute(params_from_iter(
                std::iter::once(SqlValue::Integer((start + i) as i64)).chain(cells),
            ))?;
        }
    }
    tx.commit()?;
    Ok(
        json!({"alias":name,"columns":headers,"rows":rows.len(),"file":source.path.file_name().map(|s|s.to_string_lossy()),"revision":source.rev,"sheet":options["sheet"]}),
    )
}
fn load_pdf(
    db: &mut Connection,
    source: &Snapshot,
    pdf: &crate::pdf::Document,
    options: &Value,
    name: &str,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<Value> {
    db.execute(&format!("CREATE TABLE {name} (_row INTEGER PRIMARY KEY,content TEXT, method TEXT, confidence REAL)"),[])?;
    let tx = db.transaction()?;
    let mut count = 0;
    let mut bytes = 0;
    {
        let mut add = tx.prepare(&format!("INSERT INTO {name} VALUES(?,?,?,?)"))?;
        for n in pdf.range(options)? {
            let page = pdf.page(n, options, stop)?;
            bytes += page.text.len();
            ensure!(
                bytes <= 64 * 1024 * 1024,
                "PDF text exceeds 64 MiB. Query a smaller page range."
            );
            add.execute(rusqlite::params![
                n as i64,
                page.text,
                page.method,
                page.confidence
            ])?;
            count += 1;
        }
    }
    tx.commit()?;
    pdf.check()?;
    Ok(
        json!({"alias":name,"columns":["content","method","confidence"],"rows":count,
        "file":source.path.file_name().map(|s|s.to_string_lossy()),"revision":source.rev}),
    )
}
pub fn run(store: &Store, p: &Value) -> Result<Value> {
    run_with(store, p, &tokio_util::sync::CancellationToken::new())
}
pub fn run_with(
    store: &Store,
    p: &Value,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<Value> {
    let sources = p["sources"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| vec![p.clone()]);
    ensure!(
        (1..=12).contains(&sources.len()),
        "Choose one to twelve sources"
    );
    let engine = p["engine"].as_str().unwrap_or("auto");
    ensure!(
        matches!(engine, "auto" | "duckdb" | "sqlite"),
        "Unknown SQL engine"
    );
    let mut dataset = engine == "duckdb" || p["op"] == "datasetExport";
    for f in &sources {
        if dataset {
            break;
        }
        let path = crate::store::request_path(f)?;
        dataset = store.dataset(&path, formats::kind(&path)?, stop)?.is_some();
    }
    if dataset {
        ensure!(
            engine != "sqlite",
            "This source needs DuckDB. Run the query again with automatic routing."
        );
        return crate::analytics::query(store, p, &sources, stop);
    }
    let sql = required(p, "sql")?;
    ensure!(
        sql.len() <= 32_768 && !sql.trim().trim_end_matches(';').contains(';'),
        "Enter one SELECT statement"
    );
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;")?;
    let mut info = vec![];
    let mut dependencies = vec![];
    let mut capture = None;
    let mut preview = builtin::Preview::load(store, &p["proposalId"])?;
    let target = if p["selectFor"].is_null() {
        0
    } else {
        let n = p["selectFor"]
            .as_u64()
            .context("Use a source number for selectFor")? as usize;
        ensure!(
            (1..=sources.len()).contains(&n),
            "Choose an attached table for selectFor"
        );
        n
    };
    for (i, params) in sources.iter().enumerate() {
        let source = store.source(params)?;
        ensure!(source.dataset.is_none(), "Source changed, retry this query");
        if let Some(revision) = params["revision"].as_str() {
            ensure!(revision == source.rev, "Source changed, retry this query")
        }
        let name = if i == 0 {
            "data".to_owned()
        } else {
            format!("data{}", i + 1)
        };
        ensure!(!stop.is_cancelled(), "Cancelled");
        dependencies.push(json!({"path":source.path,"root":params["root"],"revision":source.rev}));
        let mut prepared = None;
        if matches!(source.kind, "xlsx" | "csv") {
            let mut t = table::read(source.kind, &source.bytes, params)?;
            let binding = builtin::binding(&source, params, &t.sheet, &p["toolOwner"]);
            if target == i + 1 {
                capture = Some(builtin::Capture {
                    binding: binding.clone(),
                    start: t.first_row + 2,
                    len: t.rows.len().saturating_sub(1),
                });
            }
            // New selections always belong to the current job, even when
            // querying a pending proposal from a matching earlier turn.
            let preview_binding = if p["previewOwner"].is_string() {
                builtin::binding(&source, params, &t.sheet, &p["previewOwner"])
            } else {
                binding
            };
            if preview
                .as_ref()
                .is_some_and(|pr| pr.binding == preview_binding)
            {
                preview.take().unwrap().add(&mut t)?;
            }
            prepared = Some(t);
        } else {
            ensure!(target != i + 1, "Capture rows from a CSV, TSV or worksheet");
        }
        info.push(if let Some(pdf) = &source.pdf {
            load_pdf(&mut db, &source, pdf, params, &name, stop)?
        } else {
            load(&mut db, &source, params, &name, prepared)?
        });
    }
    ensure!(preview.is_none(), "Proposal changed or outside this scope");
    let mut result = select(db, p, stop, info, capture.is_some())?;
    let limit = p["limit"].as_u64().unwrap_or(200).clamp(1, 10000) as usize;
    if let Some(capture) = capture {
        builtin::capture(store, &mut result, capture, &dependencies)?;
        if let Some(rows) = result["rows"].as_array_mut()
            && rows.len() > limit
        {
            rows.truncate(limit);
            result["truncated"] = json!(true);
        }
    }
    if p["proposalId"].is_string() {
        result["proposalId"] = p["proposalId"].clone();
    }
    Ok(result)
}

pub(crate) fn project(
    store: &Store,
    p: &Value,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<Value> {
    let (headers, rows) = crate::projects::table(store, p)?;
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;")?;
    let columns = headers
        .iter()
        .map(|s| ident(s))
        .collect::<Vec<_>>()
        .join(",");
    db.execute(
        &format!("CREATE TABLE data (_row INTEGER PRIMARY KEY, {columns})"),
        [],
    )?;
    let tx = db.transaction()?;
    {
        let marks = vec!["?"; headers.len()].join(",");
        let mut insert = tx.prepare(&format!("INSERT INTO data VALUES(NULL,{marks})"))?;
        for row in &rows {
            ensure!(!stop.is_cancelled(), "Cancelled");
            insert.execute(params_from_iter(row.iter().map(|v| {
                match v {
                    Value::Null => SqlValue::Null,
                    Value::String(s) => SqlValue::Text(s.clone()),
                    Value::Number(n) => n
                        .as_i64()
                        .map(SqlValue::Integer)
                        .unwrap_or_else(|| SqlValue::Real(n.as_f64().unwrap_or_default())),
                    Value::Bool(b) => SqlValue::Integer(*b as i64),
                    _ => SqlValue::Text(v.to_string()),
                }
            })))?;
        }
    }
    tx.commit()?;
    let info =
        vec![json!({"project":p["project"],"alias":"data","columns":headers,"rows":rows.len()})];
    let mut result = select(db, p, stop, info, false)?;
    if p["captureFileIds"] == true {
        // Only projections containing a file ID or an unambiguous filename
        // can link back to an individual record. Aggregates have no such link.
        result["recordRefs"] = record_refs(&result, &headers, &rows);
    }
    Ok(result)
}

fn record_refs(result: &Value, headers: &[String], records: &[Vec<Value>]) -> Value {
    let mut refs = vec![];
    let (Some(columns), Some(rows)) = (result["columns"].as_array(), result["rows"].as_array())
    else {
        return json!([]);
    };
    let by_name = columns.iter().position(|v| v == "document");
    let by_id = columns.iter().position(|v| v == "_id");
    let (Some(id), Some(name)) = (
        headers.iter().position(|s| s == "_id"),
        headers.iter().position(|s| s == "document"),
    ) else {
        return json!([]);
    };
    if by_name.is_none() && by_id.is_none() {
        return json!([]);
    }
    for row in rows.iter().take(12) {
        let mut matches = records.iter().filter(|r| {
            by_id.is_none_or(|i| row[i] == r[id]) && by_name.is_none_or(|i| row[i] == r[name])
        });
        if let Some(record) = matches.next()
            && matches.next().is_none()
        {
            refs.push(json!({"id":record[id],"name":record[name]}));
        }
    }
    json!(refs)
}

fn select(
    mut db: Connection,
    p: &Value,
    stop: &tokio_util::sync::CancellationToken,
    info: Vec<Value>,
    capture: bool,
) -> Result<Value> {
    let sql = required(p, "sql")?;
    ensure!(
        sql.len() <= 32768 && !sql.trim().trim_end_matches(';').contains(';'),
        "Enter one SELECT statement"
    );
    db.execute_batch("PRAGMA query_only=ON;")?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 1024 * 1024)?;
    db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let token = stop.clone();
    db.progress_handler(
        5000,
        Some(move || token.is_cancelled() || Instant::now() > deadline),
    )?;
    db.authorizer(Some(|context: AuthContext<'_>| match context.action {
        AuthAction::Select => Authorization::Allow,
        AuthAction::Read { table_name, .. } if table_name.starts_with("data") => {
            Authorization::Allow
        }
        AuthAction::Function { function_name }
            if matches!(
                function_name.to_ascii_lowercase().as_str(),
                "abs"
                    | "avg"
                    | "count"
                    | "max"
                    | "min"
                    | "sum"
                    | "total"
                    | "coalesce"
                    | "nullif"
                    | "ifnull"
                    | "round"
                    | "length"
                    | "like"
                    | "glob"
                    | "lower"
                    | "upper"
                    | "trim"
                    | "ltrim"
                    | "rtrim"
                    | "instr"
                    | "replace"
                    | "substr"
                    | "substring"
                    | "group_concat"
                    | "date"
                    | "time"
                    | "datetime"
                    | "strftime"
                    | "julianday"
                    | "unixepoch"
                    | "row_number"
                    | "rank"
                    | "dense_rank"
                    | "lag"
                    | "lead"
                    | "typeof"
                    | "iif"
            ) =>
        {
            Authorization::Allow
        }
        _ => Authorization::Deny,
    }))?;
    let mut stmt = db.prepare(sql)?;
    ensure!(
        stmt.readonly() && stmt.column_count() > 0,
        "Only SELECT queries are allowed"
    );
    let columns: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let limit = p["limit"].as_u64().unwrap_or(200).clamp(1, 10000) as usize;
    let fetch = if capture {
        10_000
    } else if p["captureFileIds"] == true && columns.iter().any(|c| c == "_id") {
        // An agent selecting project IDs needs the full set, independent of
        // the short result preview used for other questions.
        5_000
    } else {
        limit
    };
    let mut cursor = stmt.query([])?;
    let mut rows = vec![];
    let mut truncated = false;
    let mut size = 0;
    while let Some(r) = cursor.next()? {
        if rows.len() == fetch {
            truncated = true;
            break;
        }
        let mut row = vec![];
        for i in 0..columns.len() {
            row.push(match r.get_ref(i)? {
                ValueRef::Text(t) => json!(std::str::from_utf8(t)?),
                ValueRef::Integer(i) => json!(i),
                ValueRef::Real(n) => json!(n),
                ValueRef::Null => Value::Null,
                ValueRef::Blob(_) => bail!("Binary results are unsupported"),
            })
        }
        size += serde_json::to_vec(&row)?.len();
        if size > 4 * 1024 * 1024 {
            truncated = true;
            break;
        }
        rows.push(row)
    }
    let digest = crate::store::hash(&serde_json::to_vec(&(&columns, &rows))?);
    Ok(
        json!({"engine":"sqlite","columns":columns,"rows":rows,"sources":info,"truncated":truncated,"sql":sql,"resultHash":digest}),
    )
}
