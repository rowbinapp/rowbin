//! One evidence format for register, spreadsheet and dataset calculations.
//! Summaries always cover the entire selection. Only the requested page gets links.
use crate::{
    links,
    store::{Store, required},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) fn page(p: &Value) -> Result<(u64, usize, &str)> {
    ensure!(
        p["section"].is_null() || p["section"].is_string(),
        "Expected a calculation section"
    );
    for key in ["limit", "offset"] {
        ensure!(
            p[key].is_null() || p[key].is_u64(),
            "Expected a non-negative integer for {key}"
        );
    }
    let section = p["section"].as_str().unwrap_or("all");
    ensure!(
        matches!(section, "all" | "included" | "review" | "filtered"),
        "Unknown calculation section"
    );
    Ok((
        p["offset"].as_u64().unwrap_or(0),
        p["limit"].as_u64().unwrap_or(50).clamp(1, 500) as usize,
        section,
    ))
}

#[derive(Default)]
struct Amount {
    value: f64,
    known: usize,
    excluded: f64,
    pending: usize,
}
impl Amount {
    fn display(&self, currency: &str) -> Value {
        json!({"currency":currency,"value":(self.known>0).then_some(self.value),
        "included":self.known,"excludedValue":(self.pending>0).then_some(self.excluded),"knownExcluded":self.pending})
    }
}

pub(crate) fn summarize(
    p: &Value,
    measure: Option<&str>,
    items: impl IntoIterator<Item = Value>,
) -> Result<Value> {
    let (offset, limit, section) = page(p)?;
    let mut amounts = BTreeMap::<String, Amount>::new();
    let mut counts = json!({"included":0,"review":0,"filtered":0});
    let mut selected = vec![];
    let mut seen = 0;
    let mut bytes = 0;
    for item in items {
        let kind = required(&item, "section")?;
        counts[kind] = json!(counts[kind].as_u64().unwrap() + 1);
        if kind != "filtered"
            && item["currency"] != "Unknown"
            && let Some(n) = item["value"].as_f64()
        {
            let a = amounts
                .entry(item["currency"].as_str().unwrap_or_default().into())
                .or_default();
            if kind == "included" {
                a.value += n;
                a.known += 1;
            } else {
                a.excluded += n;
                a.pending += 1;
            }
            ensure!(
                a.value.is_finite() && a.excluded.is_finite(),
                "Calculation exceeds numeric range"
            );
        }
        if section == "all" || section == kind {
            if seen >= offset && selected.len() < limit && bytes < 3 * 1024 * 1024 {
                bytes += serde_json::to_vec(&item)?.len();
                selected.push(item);
            }
            seen += 1;
        }
    }
    let totals: Vec<Value> = amounts.iter().map(|(code, a)| a.display(code)).collect();
    let mut out = if totals.len() == 1 {
        totals[0].clone()
    } else {
        json!({})
    };
    if totals.len() > 1 {
        let mut included = totals.iter().filter(|t| !t["value"].is_null());
        if let Some(single) = included.next()
            && included.next().is_none()
        {
            out["value"] = single["value"].clone();
            out["currency"] = single["currency"].clone();
        }
    }
    if measure.is_none() {
        out["value"] = counts["included"].clone();
    }
    out["operation"] = json!(if measure.is_some() { "sum" } else { "count" });
    out["measure"] = json!(measure);
    out["totals"] = json!(totals);
    out["counts"] = counts;
    out["offset"] = json!(offset);
    out["hasMore"] = json!(seen > offset.saturating_add(selected.len() as u64));
    out["items"] = Value::Array(selected);
    Ok(out)
}

pub(crate) fn decorate(store: &Store, p: &Value, source: &Value, out: &mut Value) -> Result<()> {
    links::check_scope(store, p)?;
    let project = source["project"].as_str();
    let stale = out["stale"] == true;
    out["revision"] = source["revision"].clone();
    out["epoch"] = source["epoch"].clone();
    out["projectVersion"] = source["projectVersion"].clone();
    out["project"] = source["project"].clone();
    out["sourceName"] = source["name"].clone();
    out["search"] = source["search"].clone();
    out["engine"] = source["engine"].clone();
    if let Some(items) = out["items"].as_array_mut() {
        for item in items {
            if p["origin"].is_string() {
                item.as_object_mut().unwrap().remove("previous");
            }
            if p["forAgent"] == true || stale || item["unavailable"] == true {
                continue;
            }
            let target = if let Some(id) = project {
                json!({"kind":"record","id":id,"file":item["file"],"field":item["field"],"revision":item["revision"],"run":item["run"],"epoch":source["epoch"]})
            } else {
                json!({"kind":"file","fileId":source["fileId"],"revision":source["revision"],
                    "sheet":source["sheet"],"range":item["cell"],"datasetRow":item["row"],"column":item["column"]})
            };
            item["appLink"] = links::bookmark(store, p, target)?["appLink"].take();
            if item["run"].is_string() {
                item["reviewLink"] = item["appLink"].clone();
            }
        }
    }
    Ok(())
}

pub(crate) fn dataset(
    store: &Store,
    p: &Value,
    stop: &tokio_util::sync::CancellationToken,
) -> Result<Value> {
    for key in ["sum", "search", "revision"] {
        ensure!(
            p[key].is_null() || p[key].is_string(),
            "Expected a string for {key}"
        );
    }
    let path = crate::store::request_path(p)?;
    links::file_access(store, p, &path)?;
    let s = store.read_source(&path, stop, true)?;
    ensure!(
        matches!(s.kind, "parquet" | "csv"),
        "Choose a CSV, TSV or Parquet dataset"
    );
    let mut out = crate::analytics::calculation(&s, p, stop)?;
    let src = json!({"name":path.file_name().map(|x|x.to_string_lossy()),"revision":s.rev,"search":p["search"],"engine":"duckdb","fileId":links::document(store,&path)?});
    decorate(store, p, &src, &mut out)?;
    Ok(out)
}

/// Keep provider prose separate from the figures computed by the service.
/// This checks explicit numbers, not causal claims or the meaning of a sentence.
#[derive(Default)]
pub(crate) struct Explanation {
    reports: Vec<Value>,
    untraced: bool,
}
impl Explanation {
    pub fn observe(&mut self, action: &Value, result: &Value) {
        match action["action"].as_str() {
            Some("show_calculation" | "rowbin_project_calculation") => {
                if result["counts"].is_object() && result["stale"] != true {
                    self.reports.push(result.clone());
                } else {
                    self.untraced = true;
                }
            }
            Some("rowbin_query" | "query") if result["rows"].is_array() => {
                let sql = action["sql"].as_str().unwrap_or("").to_ascii_lowercase();
                self.untraced |= sql
                    .split(|c: char| !c.is_alphanumeric() && c != '_')
                    .any(|s| matches!(s, "sum" | "count" | "avg" | "min" | "max"));
            }
            _ => (),
        }
    }
    pub fn finish(self, mut result: Value, request: &Value) -> Value {
        let mut warnings = vec![];
        let mut numbers = vec![];
        crate::projects::amounts(result["answer"].as_str().unwrap_or_default(), false, |n| {
            numbers.push(n)
        });
        if self.reports.is_empty() {
            let prompt = request["prompt"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase();
            if self.untraced
                || (!numbers.is_empty()
                    && [
                        "breakdown",
                        "break down",
                        "show calculation",
                        "show the calculation",
                    ]
                    .iter()
                    .any(|s| prompt.contains(s)))
            {
                warnings.push("No row breakdown supports this explanation. Check the source and any SQL results.".to_string());
            }
        } else {
            let mut expected = vec![];
            let mut allowed = vec![];
            for receipt in &self.reports {
                if receipt["totals"].as_array().is_some_and(|t| t.len() > 1) {
                    warnings.push("This calculation has separate currencies. Check each subtotal independently.".into());
                }
                let value = |v: &Value| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok());
                if let Some(n) = value(&receipt["value"]) {
                    expected.push(n);
                }
                for key in ["included", "review", "filtered"] {
                    if let Some(n) = value(&receipt["counts"][key]) {
                        allowed.push(n);
                    }
                }
                if receipt["hasMore"] == true {
                    warnings.push("The agent saw only the first page of contributions. The total covers all rows.".into());
                } else if receipt["operation"] == "sum"
                    && receipt["counts"]["included"].as_u64().unwrap_or_default() > 1
                {
                    for row in receipt["items"].as_array().into_iter().flatten() {
                        if let Some(n) = value(&row["value"]) {
                            expected.push(n);
                        }
                    }
                }
            }
            let mut extra = false;
            for n in numbers {
                if let Some(i) = expected.iter().position(|x| *x == n) {
                    expected.swap_remove(i);
                } else if !allowed.contains(&n) {
                    extra = true;
                }
            }
            if !expected.is_empty() {
                warnings.push("The explanation omits or changes a total or contributing amount. Check the rows below.".into());
            }
            if extra {
                warnings.push(
                    "The explanation contains extra figures that the calculation does not support."
                        .into(),
                );
            }
        }
        if !warnings.is_empty() {
            result["calculationWarnings"] = json!(warnings);
        }
        if !self.reports.is_empty() {
            result["calculations"] = Value::Array(self.reports);
        }
        result
    }
}
