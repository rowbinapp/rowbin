//! Local MCP tools. External callers identify files under an assigned root.
//! The assistant gets source numbers only. Both use the same projections,
//! enrichment executor and handles for intermediate results.
use crate::{
    formats::table::Table,
    jobs::Job,
    store::{Snapshot, Store, hash, now, required, uid},
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

#[derive(Clone, Copy, PartialEq)]
pub enum Tool {
    Query,
    Enrich,
}
impl Tool {
    pub const ALL: [Self; 2] = [Self::Query, Self::Enrich];
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|t| t.name() == name || t.op() == name)
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Query => "rowbin_query",
            Self::Enrich => "rowbin_enrich",
        }
    }
    pub fn op(self) -> &'static str {
        match self {
            Self::Query => "query",
            Self::Enrich => "enrich",
        }
    }
    pub fn description(self) -> &'static str {
        match self {
            Self::Query => {
                "Run one read-only SELECT on data, data2, etc. Large CSV/TSV and Parquet use embedded DuckDB. Join these with CSV/TSV or Parquet. For other files the default is SQLite. _row is the source row or page. PDFs have content, method, confidence. For editable SQLite tables use selectFor (one-based table number) and return _row for selectionId, or pass proposalId to include pending enrichment columns. A pending PDF query returns a job ID."
            }
            Self::Enrich => {
                "Propose new columns on one CSV, TSV or worksheet after review. Supply fields, optional instructions in prompt and an optional selectionId from rowbin_query. Query the proposed values using the returned proposalId before applying."
            }
        }
    }
    pub fn properties(self) -> Value {
        let s = json!({"type":"string"});
        match self {
            Self::Query => {
                json!({"sql":s,"selectFor":{"type":"integer","minimum":1,"maximum":12},"proposalId":s})
            }
            Self::Enrich => {
                json!({"fields":{"type":"array","minItems":1,"uniqueItems":true,"items":s},"prompt":s,"selectionId":s})
            }
        }
    }
    pub fn instructions(self) -> &'static str {
        match self {
            Self::Query => {
                r#"{"action":"rowbin_query","sql":"SELECT _row,* FROM data LIMIT 10"} runs read-only SQL. Large CSV/TSV and Parquet use DuckDB. For these datasets do not use selectFor, enrich or edit. Other files use SQLite. Use SQL for aggregates, counts and comparisons. The first selected row contains headers. data, data2, etc. are selected files in order. _row is the original row, page, line or paragraph. Text is in content."#
            }
            Self::Enrich => {
                r#"Use rowbin_enrich to fill new columns for CSV or spreadsheet rows. Follow this order, one JSON object per turn:
1. If the user specifies ANY subset, filter or limit, you MUST select the matching rows FIRST. Example for only open orders: {"action":"rowbin_query","selectFor":1,"sql":"SELECT _row FROM data WHERE Status = 'open'"}. Adapt the WHERE or LIMIT to the request. selectFor is the source number. Wait for the selectionId. Never broaden an empty or failed selection.
2. For selected rows: {"action":"rowbin_enrich","source":1,"selectionId":"last","fields":["Category"],"prompt":"Instructions for each row"}. Only omit selectionId to process ALL rows. Enrichment requires user approval. Include all requested fields in one call per file.
3. To analyze proposed columns before saving, query them with {"action":"rowbin_query","proposalId":"last","sql":"SELECT Category, COUNT(*) FROM data WHERE Category IS NOT NULL GROUP BY Category"}. Substitute actual field names. Use "last" for the most recent handle or copy the exact ID. Wait for results. Never claim the original file changed."#
            }
        }
    }
}

pub fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS row_selections(
        id TEXT PRIMARY KEY, binding TEXT NOT NULL, dependencies TEXT NOT NULL,
        ids TEXT NOT NULL, sql TEXT NOT NULL, created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS enrichment_runs(
        run TEXT PRIMARY KEY, proposal TEXT UNIQUE NOT NULL REFERENCES proposals(id), binding TEXT NOT NULL,
        fields TEXT NOT NULL, output TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tool_steps(
        job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, step INTEGER NOT NULL, action TEXT NOT NULL,
        output TEXT, PRIMARY KEY(job,step));")?;
    Ok(())
}

// The projection, document revision and originating job are all part of a handle.
// Knowing an ID alone never widens a pinned range or an MCP client's root.
pub fn binding(s: &Snapshot, source: &Value, sheet: &str, owner: &Value) -> String {
    hash(
        json!([
            s.path,
            s.rev,
            source["root"],
            source["share"],
            sheet,
            source["range"],
            source["selection"],
            owner
        ])
        .to_string()
        .as_bytes(),
    )
}

pub struct Output<'a> {
    pub run: &'a str,
    pub binding: &'a str,
    pub fields: &'a [&'a str],
    pub rows: &'a [Value],
}

pub fn completed(store: &Store, key: &str) -> Result<Option<Value>> {
    let row:Option<(String,String,String,String)>=store.db()?.query_row(
        "SELECT proposal,fields,output,p.status FROM enrichment_runs JOIN proposals p ON p.id=proposal WHERE run=?",
        [key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
    let Some((id, fields, rows, status)) = row else {
        return Ok(None);
    };
    ensure!(status == "pending", "This proposal was already handled");
    Ok(Some(enrichment_result(
        &id,
        &serde_json::from_str::<Vec<String>>(&fields)?,
        serde_json::from_str(&rows)?,
    )))
}
pub fn enrichment_result(id: &str, fields: &[impl serde::Serialize], rows: Vec<Value>) -> Value {
    let count = rows.len();
    let columns = fields.len();
    let answer = format!(
        "Reviewed {count} {}. {columns} new {} ready for review.",
        if count == 1 { "row" } else { "rows" },
        if columns == 1 {
            "column is"
        } else {
            "columns are"
        }
    );
    json!({"answer":answer,"fields":fields,
        "proposal":id,"proposalId":id,"pendingReview":id,"rowCount":rows.len(),"rows":rows})
}

pub struct Capture {
    pub binding: String,
    pub start: usize,
    pub len: usize,
}

pub fn capture(
    store: &Store,
    result: &mut Value,
    capture: Capture,
    dependencies: &[Value],
) -> Result<()> {
    ensure!(
        result["truncated"] != true,
        "SQL selection was truncated. Narrow it before enriching."
    );
    let columns = result["columns"]
        .as_array()
        .context("Missing result columns")?;
    let candidates = columns
        .iter()
        .enumerate()
        .filter(|(_, c)| c.as_str().is_some_and(|s| s.eq_ignore_ascii_case("_row")))
        .map(|(i, _)| i)
        .collect::<Vec<_>>();
    ensure!(
        candidates.len() == 1,
        "Select exactly one _row column from the target table"
    );
    let mut rows = BTreeSet::new();
    for row in result["rows"].as_array().context("Missing result rows")? {
        let id = row[candidates[0]]
            .as_u64()
            .context("Select integer _row values")? as usize;
        ensure!(
            (capture.start..capture.start + capture.len).contains(&id),
            "Row is outside the selected data"
        );
        rows.insert(id);
    }
    ensure!(!rows.is_empty(), "No matching rows to enrich");
    let id = uid();
    let db = store.db()?;
    db.execute(
        "INSERT INTO row_selections VALUES(?,?,?,?,?,?)",
        params![
            id,
            capture.binding,
            json!(dependencies).to_string(),
            json!(rows).to_string(),
            result["sql"].as_str(),
            now()
        ],
    )?;
    result["selectionId"] = json!(id);
    result["selectedRows"] = json!(rows.len());
    Ok(())
}

pub struct Selection {
    pub rows: BTreeSet<usize>,
    pub sql: String,
}
pub fn rows(store: &Store, selection: &Value, binding: &str) -> Result<Option<Selection>> {
    if selection.is_null() {
        return Ok(None);
    }
    let id = selection.as_str().context("Invalid selectionId")?;
    let (deps, rows, sql): (String, String, String) = store
        .db()?
        .query_row(
            "SELECT dependencies,ids,sql FROM row_selections WHERE id=? AND binding=?",
            params![id, binding],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .context("Row selection expired, changed or outside this scope")?;
    for dep in serde_json::from_str::<Vec<Value>>(&deps)? {
        let current = store.source(&dep)?;
        ensure!(
            current.rev == dep["revision"] && !current.conflict,
            "Selection source changed. Run the query again."
        );
    }
    Ok(Some(Selection {
        rows: serde_json::from_str(&rows)?,
        sql,
    }))
}

/// Only the proposed output cells are added to the projected table. Reading
/// an expanded range would reveal unselected columns between input and output.
pub struct Preview {
    pub binding: String,
    fields: Vec<String>,
    rows: Vec<Value>,
}
impl Preview {
    pub fn load(store: &Store, id: &Value) -> Result<Option<Self>> {
        if id.is_null() {
            return Ok(None);
        }
        let (binding,fields,output):(String,String,String)=store.db()?.query_row(
            "SELECT binding,fields,output FROM enrichment_runs r JOIN proposals p ON p.id=r.proposal WHERE p.id=? AND p.status='pending'",
            [id.as_str().context("Invalid proposalId")?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.context("Pending enrichment not found")?;
        Ok(Some(Self {
            binding,
            fields: serde_json::from_str(&fields)?,
            rows: serde_json::from_str(&output)?,
        }))
    }
    pub fn add(&self, t: &mut Table) -> Result<()> {
        let width = t.rows.iter().map(Vec::len).max().unwrap_or_default();
        ensure!(
            (width + self.fields.len()).saturating_mul(t.rows.len()) <= 4_000_000,
            "Select a smaller preview"
        );
        let headers = t.rows.first_mut().context("Missing table headers")?;
        headers.resize(width, String::new());
        headers.extend(self.fields.iter().cloned());
        for item in &self.rows {
            let index = item["row"].as_u64().context("Missing row index")? as usize;
            let row = t
                .rows
                .get_mut(
                    index
                        .checked_sub(t.first_row + 1)
                        .context("Invalid preview row")?,
                )
                .context("Preview row outside projection")?;
            row.resize(width, String::new());
            for field in &self.fields {
                row.push(
                    item["values"][field]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                );
            }
        }
        Ok(())
    }
}

pub fn next(job: &Job, step: i64) -> Result<Option<(Value, Option<Value>)>> {
    let data: Option<(String, Option<String>)> = job
        .db()
        .db()?
        .query_row(
            "SELECT action,output FROM tool_steps WHERE job=? AND step=?",
            params![job.id, step],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    data.map(|(a, v)| {
        Ok((
            serde_json::from_str(&a)?,
            v.map(|s| serde_json::from_str(&s)).transpose()?,
        ))
    })
    .transpose()
}
pub fn start(job: &Job, step: i64, action: &Value) -> Result<()> {
    required(action, "action")?;
    job.db().db()?.execute(
        "INSERT INTO tool_steps(job,step,action) VALUES(?,?,?)",
        params![job.id, step, action.to_string()],
    )?;
    Ok(())
}
pub fn finish(job: &Job, step: i64, result: &Value) -> Result<()> {
    job.db().db()?.execute(
        "UPDATE tool_steps SET output=? WHERE job=? AND step=?",
        params![result.to_string(), job.id, step],
    )?;
    Ok(())
}

/// Keep handles local to a single agent run. Replaying recorded steps on
/// resume rebuilds this state before the next new model action.
#[derive(Default)]
pub struct Chain {
    selections: HashMap<u64, Option<String>>,
    selection_failed: bool,
    // Full ID -> short, turn-local reference. Clients, approvals and the
    // replay journal always keep the original IDs.
    references: HashMap<String, String>,
    last_proposal: Option<String>,
    prior_owners: HashMap<String, String>,
    pending: HashMap<String, String>,
}
impl Chain {
    fn register(&mut self, kind: char, id: &str) -> String {
        let n = self.references.len() + 1;
        self.references
            .entry(id.to_owned())
            .or_insert_with(|| format!("{kind}{n}"))
            .clone()
    }

    fn expand(&self, kind: char, reference: &Value) -> Option<&str> {
        let text = reference.as_str()?;
        self.references.iter().find_map(|(id, short)| {
            (short.starts_with(kind) && (text == short || text == id)).then_some(id.as_str())
        })
    }

    // Keep the model from having to transcribe UUIDs. Only references issued
    // by this chain can resolve. The executor still checks the source binding.
    pub fn shorten(&self, value: &mut Value) {
        for key in ["selectionId", "proposalId"] {
            if let Some(short) = value[key].as_str().and_then(|id| self.references.get(id)) {
                value[key] = json!(short);
            }
        }
    }

    // Only the broker may associate a prior job with a proposal. A client
    // cannot choose an owner by supplying it as a tool argument.
    pub fn remember(&mut self, path: &str, proposal: &str, owner: &str) -> String {
        self.last_proposal = Some(proposal.to_owned());
        self.pending.insert(path.to_owned(), proposal.to_owned());
        self.prior_owners
            .insert(proposal.to_owned(), owner.to_owned());
        self.register('p', proposal)
    }
    pub fn preview_owner(&self, id: &Value) -> Option<&String> {
        self.prior_owners.get(id.as_str()?)
    }

    pub fn resolve(&self, action: &mut Value) -> Result<()> {
        match action["action"].as_str().and_then(Tool::parse) {
            Some(Tool::Enrich) => {
                const RETRY: &str = "Selection missing. No rows were sent. Your next action must be rowbin_query with selectFor and SELECT _row FROM data WHERE ... using the user’s filter. Wait for a valid selectionId before requesting enrichment.";
                ensure!(!self.selection_failed, RETRY);
                let source = action["source"].as_u64().unwrap_or(1);
                let latest = self.selections.get(&source);
                if action["selectionId"] == "last"
                    || action["selectionId"].is_null() && latest.is_some()
                {
                    let id = latest.and_then(Option::as_deref).context(RETRY)?;
                    action["selectionId"] = json!(id);
                } else if !action["selectionId"].is_null() {
                    action["selectionId"] =
                        json!(self.expand('s', &action["selectionId"]).context(RETRY)?);
                }
            }
            Some(Tool::Query) if !action["proposalId"].is_null() => {
                let id = if action["proposalId"] == "last" {
                    self.last_proposal.as_deref()
                } else {
                    self.expand('p', &action["proposalId"])
                };
                action["proposalId"] = json!(id.context(
                    "No such proposed columns. For new columns first request rowbin_enrich and wait for its proposalId. Query existing columns without proposalId."
                )?);
            }
            _ => (),
        }
        Ok(())
    }

    pub fn pending(&self, job: &Job, action: &Value) -> Option<&String> {
        let source = action["source"].as_u64().unwrap_or(1);
        let path = job.request["sources"].get(source.checked_sub(1)? as usize)?["path"].as_str()?;
        self.pending.get(path)
    }

    pub fn observe(&mut self, job: &Job, action: &Value, result: &Value) {
        if action["action"] == Tool::Query.name() && !action["selectFor"].is_null() {
            // Failed filters may name no valid source at all. Require a
            // successful filter before allowing another enrichment, even
            // if the model drops the handle or runs an unrelated query.
            let id = result["selectionId"].as_str();
            self.selection_failed = id.is_none();
            if let Some(id) = id {
                self.register('s', id);
            }
            if let Some(source) = action["selectFor"].as_u64() {
                self.selections.insert(source, id.map(str::to_owned));
            }
        }
        if action["action"] == Tool::Enrich.name()
            && !action["selectionId"].is_null()
            && result["error"].is_string()
            && result["proposalId"].is_null()
        {
            self.selection_failed = true;
        }
        if let Some(id) = result["proposalId"].as_str()
            && action["action"] == Tool::Enrich.name()
        {
            self.register('p', id);
            self.last_proposal = Some(id.to_owned());
            let n = action["source"].as_u64().unwrap_or(1);
            if let Some(path) = job.request["sources"][n as usize - 1]["path"].as_str() {
                self.pending.insert(path.to_owned(), id.to_owned());
            }
        }
    }
}

/// Accept existing action names and an MCP-style call. Never forward model
/// paths, roots, provider IDs, or approval flags to the local dispatcher.
pub fn normalize(mut action: Value) -> Result<Value> {
    if action["action"] == "mcp"
        && matches!(action["server"].as_str(), Some("rowbin" | "builtin"))
        && let Some(tool) = action["tool"].as_str().and_then(Tool::parse)
    {
        action = action["arguments"].take();
        ensure!(action.is_object(), "Expected tool arguments");
        action["action"] = json!(tool.name());
    }
    if let Some(tool) = required(&action, "action").ok().and_then(Tool::parse) {
        let properties = tool.properties();
        ensure!(
            action
                .as_object()
                .unwrap()
                .keys()
                .all(|key| matches!(key.as_str(), "action" | "source")
                    || properties.get(key).is_some()),
            "Only attached source numbers and declared tool inputs are allowed"
        );
        if !action["source"].is_null() {
            ensure!(
                action["source"].as_u64().is_some_and(|n| n > 0),
                "Choose a source number"
            );
        }
        action["action"] = json!(tool.name());
    }
    Ok(action)
}
