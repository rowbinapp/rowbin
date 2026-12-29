//! Keep intentional exclusions distinct from a condition that could not be
//! evaluated because a reviewed field is unavailable.
use super::{
    records::{column, get_field, matches_filter, text},
    *,
};
use crate::calculation::{decorate, summarize};

pub(super) fn valid_code(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|c| c.is_ascii_uppercase())
}
pub(super) fn currency(field: &Value, row: &Value) -> Option<String> {
    if let Some(key) = field["currencyField"].as_str() {
        let s = text(column(row, key)).trim().to_ascii_uppercase();
        return Some(if valid_code(&s) { s } else { "Unknown".into() });
    }
    field["currencyCode"].as_str().map(String::from)
}
fn problem(cell: &Value) -> &'static str {
    match cell["proposed"]["state"].as_str() {
        Some("verified") => "Awaiting review",
        Some("ambiguous") => "Ambiguous match",
        Some("unsupported") => "Unsupported evidence",
        _ if cell["state"] == "stale" => "Stale value",
        _ => "Missing value",
    }
}

pub(super) fn issue<'a>(
    proj: &Project,
    row: &Value,
    filters: &'a Value,
    filter: &str,
    kind: &Value,
) -> (&'static str, &'a str, String) {
    if kind.as_str().is_some_and(|k| row["kind"] != k) {
        return ("filtered", "", "File type".into());
    }
    if !filter.is_empty()
        && !text(&row["name"]).to_lowercase().contains(filter)
        && !row["cells"]
            .as_object()
            .unwrap()
            .values()
            .any(|c| text(&c["value"]).to_lowercase().contains(filter))
    {
        return ("filtered", "", "Text filter".into());
    }
    let mut missing = None;
    for f in filters.as_array().into_iter().flatten() {
        if matches_filter(row, f) {
            continue;
        }
        let k = f["field"].as_str().unwrap();
        if column(row, k).is_null() && !matches!(f["op"].as_str(), Some("empty" | "unverified")) {
            // A lookup never matches its own reference file. It cannot be
            // assigned by reviewing a proposal on that file.
            if row["reference"] == true
                && get_field(proj, k).is_ok_and(|field| field["lookup"]["file"] == row["id"])
            {
                return ("filtered", k, "Reference table".into());
            }
            missing.get_or_insert(k);
        } else {
            return (
                "filtered",
                k,
                format!("{} {} {}", k, text(&f["op"]), text(&f["value"])),
            );
        }
    }
    if row["state"] == "missing" {
        return ("review", "", "Missing file".into());
    }
    if let Some(k) = missing {
        return ("review", k, problem(&row["cells"][k]).into());
    }
    ("included", "", "".into())
}

fn field_id<'a>(proj: &'a Project, name: &'a str) -> Result<&'a str> {
    if matches!(name, "document" | "status" | "kind" | "_id") {
        return Ok(name);
    }
    required(
        proj.fields()
            .iter()
            .find(|f| f["label"] == name)
            .context("Unknown chart column")?,
        "id",
    )
}

// Build all requested measures from a single revision-checked register read.
pub(crate) fn trace(
    store: &Store,
    p: &Value,
    measures: &[String],
    group: Option<&str>,
    labels: bool,
) -> Result<Value> {
    let proj = project(store, p)?;
    let view = records::view(&proj, p)?;
    let options = if p["registerOptions"].is_object() {
        &p["registerOptions"]
    } else {
        p
    };
    let filter = options["filter"].as_str().unwrap_or("").to_lowercase();
    let kind = &options["kind"];
    let group = group
        .map(|g| if labels { field_id(&proj, g) } else { Ok(g) })
        .transpose()?;
    if let Some(g) = group
        && !matches!(g, "document" | "status" | "kind" | "_id")
    {
        get_field(&proj, g)?;
    }
    let mut fields = vec![];
    for name in measures {
        let id = if labels { field_id(&proj, name)? } else { name };
        let f = get_field(&proj, id)?;
        ensure!(
            labels || matches!(f["type"].as_str(), Some("number" | "currency")),
            "Choose a numeric field"
        );
        fields.push((id, f));
    }
    let all = records::unfiltered(store, &proj, p)?;
    let sources: std::collections::HashMap<_, _> = all
        .iter()
        .filter(|r| r["reference"] == true)
        .map(|r| (r["id"].as_str().unwrap(), &r["name"]))
        .collect();
    let mut items = vec![];
    for row in &all {
        let (state, blocked, reason) = issue(&proj, row, &view["filters"], &filter, kind);
        let mut entry =
            json!({"name":row["name"],"file":row["id"],"revision":row["revision"],"section":state});
        if row["state"] != "ready" {
            entry["unavailable"] = json!(true);
        }
        if let Some(g) = group {
            let label = text(column(row, g));
            entry["group"] = json!(if labels && label.trim().is_empty() {
                ""
            } else {
                &label
            });
        }
        if !reason.is_empty() {
            entry["reason"] = json!(reason);
        }
        if !blocked.is_empty() && state == "review" {
            details(&mut entry, row, blocked, true);
        }
        let mut data = vec![];
        for (field, schema) in &fields {
            let value = if row["state"] == "missing" {
                &Value::Null
            } else {
                column(row, field)
            };
            let mut v = json!({"value":value.as_f64().or_else(||value.as_str()?.trim().parse::<f64>().ok().filter(|v|v.is_finite()))});
            if let Some(code) = currency(schema, row) {
                if code == "Unknown" && state == "included" {
                    v["section"] = json!("review");
                    v["reason"] = json!("Missing currency");
                    details(&mut v, row, required(schema, "currencyField")?, true);
                }
                if let Some(key) = schema.get("currencyField") {
                    v["currencyField"] = key.clone();
                }
                v["currency"] = json!(code);
            }
            if state == "included" && v["field"].is_null() {
                if v["value"].is_null() {
                    v["section"] = json!("review");
                    v["reason"] = json!(problem(&row["cells"][field]));
                }
                let missing = v["value"].is_null();
                details(&mut v, row, field, missing);
            }
            data.push(v);
        }
        for item in std::iter::once(&mut entry).chain(data.iter_mut()) {
            if let Some(id) = item["evidence"]["file"].as_str()
                && let Some(name) = sources.get(id)
            {
                item["evidence"]["name"] = (*name).clone();
            }
        }
        entry["values"] = Value::Array(data);
        items.push(entry);
    }
    ensure!(
        load(&*store.db()?, &proj.id)?.epoch == proj.epoch,
        "Register changed. Reopen the calculation."
    );
    Ok(
        json!({"items":items,"measures":measures,"group":group,"filters":view["filters"],"filter":filter,"kind":kind,
        "view":view["name"],"epoch":proj.epoch,"projectVersion":proj.version,"name":proj.name,"project":proj.id}),
    )
}
fn details(item: &mut Value, row: &Value, field: &str, review: bool) {
    item["field"] = json!(field);
    let cell = &row["cells"][field];
    let proposal = &cell["proposed"];
    let candidate = if review && !proposal.is_null() {
        item["previous"] = cell["accepted"]["value"].clone();
        if proposal["state"] != "unsupported" && proposal["revision"] == row["revision"] {
            item["run"] = proposal["run"].clone();
            item["proposed"] = proposal["value"].clone();
        }
        proposal
    } else if cell["manual"].is_object() {
        item["manual"] = json!(true);
        return;
    } else {
        &cell["accepted"]
    };
    if let Some(e) = candidate["evidence"].as_object() {
        for key in [
            "file", "revision", "cell", "sheet", "part", "location", "method",
        ] {
            if let Some(v) = e.get(key) {
                item["evidence"][key] = v.clone();
            }
        }
    }
}

pub(crate) fn from_trace(trace: &Value, p: &Value, index: usize, blank: &str) -> Result<Value> {
    let measure = trace["measures"][index].as_str();
    let category = p["category"].as_str();
    let rows = trace["items"]
        .as_array()
        .context("Missing register snapshot")?;
    let items = rows.iter().filter_map(|r| {
        if let Some(label) = category {
            let key = r["group"].as_str().unwrap_or_default();
            if (if key.is_empty() { blank } else { key }) != label {
                return None;
            }
        }
        let mut item = r.clone();
        let values = item.as_object_mut()?.remove("values")?;
        if let Some(value) = values[index].as_object() {
            item.as_object_mut()?.extend(value.clone());
        }
        if measure.is_none() {
            item["value"] = json!(1);
        }
        Some(item)
    });
    let mut out = summarize(p, measure, items)?;
    for k in ["view", "filters", "filter", "kind", "group"] {
        out[k] = trace[k].clone();
    }
    Ok(out)
}

pub(super) fn report(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    for key in ["view", "value", "filter", "kind", "group", "category"] {
        ensure!(
            p[key].is_null() || p[key].is_string(),
            "Expected a string for {key}"
        );
    }
    ensure!(
        p["epoch"].is_null() || p["epoch"] == proj.epoch,
        "Register changed. Reopen the calculation."
    );
    let values: Vec<_> = p["value"].as_str().map(String::from).into_iter().collect();
    let group = p["group"].as_str();
    ensure!(
        group.is_some() == p["category"].is_string(),
        "Choose a grouping column and category"
    );
    let trace = trace(store, p, &values, group, false)?;
    let mut out = from_trace(&trace, p, 0, "Unassigned")?;
    decorate(store, p, &trace, &mut out)?;
    Ok(out)
}
