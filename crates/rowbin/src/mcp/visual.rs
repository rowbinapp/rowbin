//! Public MCP schemas and the small adapter into the local chart/link broker.
//! Only relative paths, source descriptions and chart settings cross this boundary.
use super::*;
use crate::{links, sharing::files};

pub(crate) fn tools() -> Vec<Tool> {
    let s = json!({"type":"string","minLength":1});
    let n = json!({"type":"integer","minimum":1});
    let file = json!({"path":s,"range":s,"sheet":s,"languages":s,"revision":s});
    let mut source = file.clone();
    source.as_object_mut().unwrap().extend(json!({
       "project":s, "view":s, "projectVersion":n,"epoch":{"type":"integer","minimum":0},
       "header":{"type":"boolean"},"proposalId":s,"sql":s,"limit":n,"resultHash":s,"search":s,
       "engine":{"type":"string","enum":["auto","sqlite","duckdb"]},
       "sources":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"object","properties":file,"required":["path"],"additionalProperties":false}}
    }).as_object().unwrap().clone());
    let src = json!({"type":"object","additionalProperties":false,"properties":source,
       "description":"A relative CSV/TSV, Parquet or XLSX path. Use search to filter dataset rows, or sheet and range for editable grids, or a shared project and optional saved view. For read-only SQL supply sql with path, sources or project. Pass inspected revisions and the query resultHash when available to require exactly the reviewed data."});
    let spec = json!({"type":"object","additionalProperties":false,"properties":{
       "type":{"type":"string","enum":["bar","column","line","pie"]},"x":s,
       "y":{"type":"array","items":s,"maxItems":16},"title":s,"xTitle":{"type":"string"},"yTitle":{"type":"string"},
       "aggregation":{"type":"string","enum":["none","count","sum","average","min","max"]},
       "sort":{"type":"string","enum":["source","label","valueAsc","valueDesc"]}
    }});
    vec![
        tool(
            "rowbin_chart_calculation",
            "Inspect a count or sum by category and series, using a chart id and version from this connection. Include project for a project chart.",
            json!({"id":s,"version":n,"category":s,"series":s,"project":s,"section":s,"offset":{"type":"integer","minimum":0},"limit":n}),
            &["id", "version", "category"],
        ),
        tool(
            "rowbin_create_chart",
            "Create a reviewable chart draft from real data. Inspect the source first. Set spec.x to the category column and spec.y to numeric column names, or choose count. Return appLink to the user. No changes to source files.",
            json!({"source":src,"spec":spec}),
            &["source"],
        ),
        tool(
            "rowbin_update_chart",
            "Revise your draft or propose a new draft over a saved chart. Use id and version from list_charts. Include project for project charts. Return appLink for review.",
            json!({"id":s,"version":n,"project":s,"spec":spec}),
            &["id", "version", "spec"],
        ),
        tool(
            "rowbin_list_charts",
            "List this connection's chart drafts and saved charts with versions and appLink. Include project for project charts.",
            json!({"project":s,"status":{"type":"string","enum":["draft","saved"]}}),
            &[],
        ),
        tool(
            "rowbin_export_chart",
            "Return the last chart image as base64 PNG or SVG. No disk writes. Include project for project charts.",
            json!({"id":s,"project":s,"version":n,"format":{"type":"string","enum":["png","svg"]}}),
            &["id", "format"],
        ),
        tool(
            "rowbin_get_link",
            "Get an appLink to a file or selection, a project or view, or an existing chart, review or activity by id. For project items include project. Local navigation only. Never pass an action or a URL.",
            json!({"kind":{"type":"string","enum":["file","project","chart","review","activity"]},"path":s,"sheet":s,"range":s,"page":n,"line":n,"paragraph":n,"revision":s,"project":s,"view":s,"id":s}),
            &["kind"],
        ),
    ]
}
pub(crate) fn supported(op: &str) -> bool {
    matches!(
        op,
        "chart_calculation"
            | "create_chart"
            | "update_chart"
            | "export_chart"
            | "list_charts"
            | "get_link"
    )
}
/// Reject nested keys even with clients that skip MCP schema validation.
/// In particular never let a caller provide an internal fileId, owner or raw series.
fn validate(value: &Value, schema: &Value) -> Result<()> {
    if let Some(values) = schema["enum"].as_array() {
        ensure!(values.contains(value), "Unsupported choice")
    }
    match schema["type"].as_str() {
        Some("object") => {
            let o = value.as_object().context("Expected an object")?;
            for (key, v) in o {
                let prop = schema["properties"]
                    .get(key)
                    .context("Unsupported argument")?;
                validate(v, prop)?;
            }
            for key in schema["required"].as_array().into_iter().flatten() {
                ensure!(o.contains_key(key.as_str().unwrap()), "Missing {key}");
            }
        }
        Some("array") => {
            let a = value.as_array().context("Expected an array")?;
            ensure!(
                a.len() as u64 >= schema["minItems"].as_u64().unwrap_or(0)
                    && a.len() as u64 <= schema["maxItems"].as_u64().unwrap_or(u64::MAX),
                "Invalid item count"
            );
            for v in a {
                validate(v, &schema["items"])?;
            }
        }
        Some("string") => ensure!(
            value
                .as_str()
                .is_some_and(|s| s.len() >= schema["minLength"].as_u64().unwrap_or(0) as usize),
            "Expected text"
        ),
        Some("integer") => ensure!(
            value
                .as_u64()
                .is_some_and(|v| v >= schema["minimum"].as_u64().unwrap_or(0)),
            "Invalid number"
        ),
        Some("boolean") => ensure!(value.is_boolean(), "Expected a boolean"),
        _ => bail!("Unknown field"),
    }
    Ok(())
}

pub(crate) fn request(
    root: &Path,
    fixed: Option<&str>,
    managed: bool,
    op: &str,
    mut a: Value,
    schema: &Tool,
) -> Result<Value> {
    validate(&a, &Value::Object((*schema.input_schema).clone()))?;
    let project = if op == "create_chart" {
        a["source"]["project"].as_str()
    } else if a["kind"] == "project" {
        a["id"].as_str().or_else(|| a["project"].as_str())
    } else {
        a["project"].as_str()
    };
    if let Some(fixed) = fixed {
        ensure!(
            project.is_none_or(|id| id == fixed),
            "Outside the authorized project"
        );
    }
    let project = project.or(fixed).map(String::from);
    ensure!(
        managed || fixed.is_some() || project.is_none(),
        "Use a project-scoped server"
    );
    if let Some(id) = &project {
        ensure!(
            a["project"].is_null() || a["project"] == *id,
            "Mismatched project"
        );
        a["project"] = json!(id);
        a["projectGrant"] = json!(id);
    }
    let file = |s: &mut Value| -> Result<()> {
        ensure!(project.is_none(), "File outside this project");
        s["path"] = json!(files::scoped(root, required(s, "path")?)?);
        Ok(())
    };
    if op == "get_link" {
        a["op"] = json!("link");
        if a["kind"] == "file" {
            ensure!(a["id"].is_null() && a["view"].is_null(), "Choose a file");
            ensure!(
                ["range", "line", "paragraph", "page"]
                    .into_iter()
                    .filter(|k| !a[*k].is_null())
                    .count()
                    <= 1,
                "Choose one location"
            );
            file(&mut a)?;
        } else {
            ensure!(
                [
                    "path",
                    "sheet",
                    "range",
                    "page",
                    "line",
                    "paragraph",
                    "revision"
                ]
                .iter()
                .all(|k| a[*k].is_null()),
                "Choose a file for that location"
            );
            if a["kind"] == "project" {
                a["id"] = json!(project.as_ref().context("Choose a project")?);
            } else {
                required(&a, "id")?;
                ensure!(a["view"].is_null(), "Only projects have views");
            }
        }
    } else {
        a["op"] = json!("chart");
        a["action"] = json!(if op == "chart_calculation" {
            "calculation"
        } else if op == "list_charts" {
            "list"
        } else {
            op.trim_end_matches("_chart")
        });
        if op == "create_chart" {
            let s = &mut a["source"];
            if let Some(id) = &project {
                ensure!(
                    [
                        "sheet",
                        "range",
                        "header",
                        "path",
                        "sources",
                        "revision",
                        "languages",
                        "proposalId"
                    ]
                    .iter()
                    .all(|k| s[*k].is_null()),
                    "Choose a project or files"
                );
                s["project"] = json!(id);
            } else {
                ensure!(
                    s["view"].is_null() && s["epoch"].is_null() && s["projectVersion"].is_null(),
                    "Choose a project for this view"
                );
                if !s["sources"].is_null() {
                    ensure!(
                        s["sql"].is_string() && s["path"].is_null(),
                        "Use sources for an SQL query"
                    );
                    for item in s["sources"].as_array_mut().unwrap() {
                        file(item)?;
                    }
                } else {
                    file(s)?;
                }
            }
            ensure!(
                s["sql"].is_string() || (s["limit"].is_null() && s["resultHash"].is_null()),
                "Select a query for this limit or resultHash"
            );
        }
    }
    a["origin"] = json!(root);
    Ok(a)
}

// Reuse the broker request's trusted scope. Optional navigation must never
// turn a completed action into an error if its target disappeared meanwhile.
pub(crate) fn bookmark(p: &Value, out: &Value) -> Option<Value> {
    if !out.is_object() || !out["appLink"].is_null() {
        return None;
    }
    let mut link = links::owner(p);
    if link["origin"].is_null() {
        link["origin"] = p["root"].clone();
    }
    if link["origin"].is_null() {
        return None;
    }
    link["op"] = json!("link");
    if out["id"].is_string()
        && matches!(
            out["status"].as_str(),
            Some("running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted")
        )
    {
        link["id"] = out["id"].clone();
        link["kind"] = json!(if out["status"] == "waiting" {
            "review"
        } else {
            "activity"
        });
    } else if out["plan"].is_string() || (out["id"].is_string() && out["status"] == "pending") {
        link["kind"] = json!("review");
        link["project"] = p["projectGrant"].clone();
        link["id"] = if out["plan"].is_string() {
            out["plan"].clone()
        } else {
            out["id"].clone()
        };
    } else if p["op"] == "project" {
        link["kind"] = json!("project");
        link["id"] = p["project"].clone();
        link["view"] = p["view"].clone();
    } else if p["op"] == "chart" && p["action"] == "export" {
        link["kind"] = json!("chart");
        link["id"] = p["id"].clone();
    } else if matches!(
        p["op"].as_str(),
        Some(
            "inspect"
                | "query"
                | "edit"
                | "apply"
                | "save"
                | "create"
                | "open"
                | "versions"
                | "versionDiff"
                | "move"
                | "duplicate"
        )
    ) {
        link["kind"] = json!("file");
        link["path"] = if out["path"].is_string() {
            out["path"].clone()
        } else {
            p["path"].clone()
        };
        if matches!(p["op"].as_str(), Some("inspect" | "query")) {
            for key in ["sheet", "range"] {
                link[key] = p[key].clone();
            }
            link["revision"] = out["revision"].clone();
        }
    } else {
        return None;
    }
    Some(link)
}
// A completed job may have a separate pending change. Keep the execution
// link and the review link distinct so clients can present both.
fn review(p: &Value, out: &Value) -> Option<Value> {
    let result = &out["result"];
    let id = result["proposalId"]
        .as_str()
        .or_else(|| result["plan"].as_str())?;
    let mut link = links::owner(p);
    if !link["origin"].is_string() {
        return None;
    }
    link["op"] = json!("link");
    link["kind"] = json!("review");
    link["id"] = json!(id);
    link["project"] = p["projectGrant"].clone();
    Some(link)
}
pub(crate) fn decorate(db: &Store, p: &Value, out: &mut Value) {
    if let Some(items) = out.as_array_mut() {
        if p["op"] == "proposals" {
            for item in items {
                decorate(db, p, item);
            }
        }
        return;
    }
    if let Some(link) = review(p, out)
        && let Ok(v) = links::make(db, &link)
    {
        out["result"]["reviewLink"] = v["appLink"].clone();
    }
    if let Some(link) = bookmark(p, out)
        && let Ok(v) = links::make(db, &link)
    {
        out["appLink"] = v["appLink"].clone();
    }
}
pub(super) async fn call_linked(p: Value) -> Result<Value> {
    let mut out = call(p.clone()).await?;
    if let Some(link) = review(&p, &out)
        && let Ok(v) = call(link).await
    {
        out["result"]["reviewLink"] = v["appLink"].clone();
    }
    if let Some(link) = bookmark(&p, &out)
        && let Ok(v) = call(link).await
    {
        out["appLink"] = v["appLink"].clone();
    }
    Ok(out)
}
