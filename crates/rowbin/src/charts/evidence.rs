//! Never accept a client-computed point or snapshot. Persist private row
//! references with the chart body, separate from the public plot response.
use super::*;
use crate::{calculation, formats, projects::calculation as register};
use std::collections::HashMap;

fn register_trace(store: &Store, c: &Value) -> Result<Value> {
    let measures: Vec<String> = serde_json::from_value(c["spec"]["y"].clone())?;
    let trace = register::trace(
        store,
        &c["source"],
        &measures,
        c["spec"]["x"].as_str(),
        true,
    )?;
    let mut units = HashMap::new();
    for row in trace["items"].as_array().unwrap() {
        if row["section"] != "included" {
            continue;
        }
        for (i, item) in row["values"].as_array().unwrap().iter().enumerate() {
            if !item["value"].is_null()
                && let Some(unit) = item["currency"].as_str()
            {
                ensure!(
                    unit != "Unknown",
                    "Resolve missing currencies before plotting this chart."
                );
                let by_unit =
                    trace["group"] == item["currencyField"] && !item["currencyField"].is_null();
                let prev = units
                    .entry((by_unit.then_some(&row["group"]), i))
                    .or_insert(unit);
                ensure!(
                    *prev == unit,
                    "Group by currency or filter to one currency before plotting."
                );
            }
        }
    }
    Ok(trace)
}
fn grid_columns(t: &calc::Data, c: &Value) -> Result<(usize, Vec<usize>)> {
    let col = |name: &Value| {
        t.columns
            .iter()
            .position(|s| s == name)
            .context("Column unavailable")
    };
    let x = col(&c["spec"]["x"])?;
    let y = c["spec"]["y"]
        .as_array()
        .unwrap()
        .iter()
        .map(col)
        .collect::<Result<Vec<_>>>()?;
    Ok((x, y))
}

fn row_name(row: &[Value]) -> String {
    row.first()
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(100)
        .collect()
}

fn grid_trace(t: &calc::Data, c: &Value) -> Result<Value> {
    let (x, y) = grid_columns(t, c)?;
    let blank = required(c, "missingLabel")?;
    let mut entries = vec![];
    let mut size = 0;
    for (i, row) in t.rows.iter().enumerate() {
        let group = calc::label(row.get(x).unwrap_or(&Value::Null), blank);
        let name = row_name(row);
        let values = y
            .iter()
            .map(|j| row.get(*j).and_then(calc::number))
            .collect::<Vec<_>>();
        let item = json!([group, i, name, values]);
        size += serde_json::to_vec(&item)?.len() + 1;
        if size > 8 * 1024 * 1024 {
            return Ok(Value::Null);
        }
        entries.push(item);
    }
    Ok(json!({"rows":entries,"x":x,"y":y}))
}
pub(super) fn capture(
    store: &Store,
    table: &source::Input,
    c: &mut Value,
    save: bool,
) -> Result<()> {
    let src = &c["source"];
    let agg = c["spec"]["aggregation"].as_str();
    let supported =
        matches!(agg, Some("sum" | "count")) && src["sql"].is_null() && src["proposalId"].is_null();
    let trace = if src["project"].is_string() && src["sql"].is_null() && src["proposalId"].is_null()
    {
        if supported {
            register_trace(store, c)?
        } else {
            if matches!(agg, Some("average" | "min" | "max" | "none")) {
                let _ = register_trace(store, c)?;
            }
            Value::Null
        }
    } else if supported
        && save
        && let source::Input::Table(t) = table
    {
        grid_trace(t, c)?
    } else {
        Value::Null
    };
    c["evidenceVersion"] = json!(1);
    if !save {
        c.as_object_mut().unwrap().remove("groups");
        return Ok(());
    }
    c["trace"] = trace;
    if serde_json::to_vec(c)?.len() > 8 * 1024 * 1024 {
        c["trace"] = Value::Null;
    }
    Ok(())
}
fn grid(table: Option<&calc::Data>, c: &Value, p: &Value, series: usize) -> Result<Value> {
    let src = &c["source"];
    let measure = c["spec"]["y"][series].as_str();
    let item = |column: usize, i: usize, name: &str, value: Value| {
        let row = src["firstRow"].as_u64().unwrap_or(1) as usize + i;
        let col = src["firstColumn"].as_u64().unwrap_or_default() as usize + column;
        let name = if name.is_empty() {
            format!("Row {}", row + 1)
        } else {
            name.to_owned()
        };
        let value = if measure.is_none() { json!(1) } else { value };
        json!({"name":name,"cell":formats::address(row,col),"value":value,
            "section":if value.is_null(){"review"}else{"included"},"reason":if value.is_null(){"Missing value"}else{""}})
    };
    // Preview and over-budget charts only materialize the requested page.
    if let Some(t) = table {
        let (x, y) = grid_columns(t, c)?;
        let col = y.get(series).copied().unwrap_or(x);
        let blank = required(c, "missingLabel")?;
        let items = t.rows.iter().enumerate().filter_map(|(i, row)| {
            let label = calc::label(row.get(x).unwrap_or(&Value::Null), blank);
            (p["category"] == label).then(|| {
                item(
                    col,
                    i,
                    &row_name(row),
                    json!(row.get(col).and_then(calc::number)),
                )
            })
        });
        return calculation::summarize(p, measure, items);
    }
    let trace = &c["trace"];
    let col = trace["y"][series]
        .as_u64()
        .or_else(|| trace["x"].as_u64())
        .context("Missing spreadsheet column")? as usize;
    let rows = trace["rows"]
        .as_array()
        .context("Missing spreadsheet evidence")?;
    let items = rows.iter().filter(|r| r[0] == p["category"]).map(|r| {
        item(
            col,
            r[1].as_u64().unwrap() as usize,
            r[2].as_str().unwrap_or_default(),
            r[3][series].clone(),
        )
    });
    calculation::summarize(p, measure, items)
}
fn unavailable(c: &Value, message: &str) -> Value {
    let src = &c["source"];
    let revisions = src["sources"].as_array().map(|files| {
        files
            .iter()
            .map(|f| json!({"name":f["name"],"revision":f["revision"]}))
            .collect::<Vec<_>>()
    });
    json!({"unavailable":message,"sql":src["sql"],"sources":revisions,"items":[]})
}
pub(super) fn report(store: &Store, p: &Value, stop: &CancellationToken) -> Result<Value> {
    let remote = p["origin"].is_string();
    let c = if let Some(id) = p["id"].as_str() {
        can_open(store, p, id)?;
        let saved = info(store, id)?;
        ensure!(
            p["version"] == saved["version"],
            "Chart changed. Reopen the latest version."
        );
        saved
    } else {
        ensure!(!remote, "Choose a saved chart or draft");
        calculate(store, p, &p["source"], &p["spec"], false, stop)?
    };
    let src = &c["source"];
    let stale = source::verify(store, src).is_err();
    ensure!(!remote || !stale, "Source changed. Review the latest data.");
    let spec = &c["spec"];
    let category = required(p, "category")?;
    let i = c["data"]["labels"]
        .as_array()
        .unwrap()
        .iter()
        .position(|v| v == category)
        .context("Unknown category")?;
    let series = c["data"]["series"].as_array().unwrap();
    let j = if p["series"].is_null() && series.len() == 1 {
        0
    } else {
        series
            .iter()
            .position(|v| v["name"] == p["series"])
            .context("Choose a chart series")?
    };
    let point = &series[j]["values"][i];
    let blank = c["missingLabel"].as_str().unwrap_or("Unassigned");
    let mut out = if src["sql"].is_string() {
        unavailable(
            &c,
            "This SQL result has no verified mapping to individual source rows.",
        )
    } else if src["proposalId"].is_string() {
        unavailable(
            &c,
            "This chart includes proposed columns. Review the changes first.",
        )
    } else if !matches!(spec["aggregation"].as_str(), Some("sum" | "count")) {
        unavailable(&c, "Choose Sum or Count for a row breakdown.")
    } else if c["evidenceVersion"] != 1 {
        unavailable(
            &c,
            "This chart predates calculation evidence. Preview a refresh.",
        )
    } else if stale && c["trace"].is_null() {
        let mut v = unavailable(
            &c,
            "The source changed. Only the saved summary is available. Preview a refresh for current rows.",
        );
        if let Some(groups) = c["groups"].as_array() {
            let mut included = 0;
            let mut total = 0;
            for g in groups
                .iter()
                .filter(|g| calc::label(&g[0], blank) == category)
            {
                included += g[2][j].as_u64().unwrap_or(0);
                total += g[1].as_u64().unwrap_or(0);
            }
            v["counts"] = json!({"included":included,"review":total-included});
        }
        v
    } else if src["project"].is_string() {
        let fresh;
        let trace = if remote || c["trace"].is_null() {
            fresh = register_trace(store, &c)?;
            ensure!(
                c["trace"].is_null() || fresh == c["trace"],
                "Register evidence changed. Refresh the chart."
            );
            &fresh
        } else {
            &c["trace"]
        };
        register::from_trace(trace, p, j, blank)?
    } else if src["engine"] == "duckdb" {
        let snap = store.read_source(&links::path(store, required(src, "fileId")?)?, stop, true)?;
        let mut options = p.clone();
        options["revision"] = src["revision"].clone();
        options["search"] = src["search"].clone();
        options["group"] = spec["x"].clone();
        options["sum"] = spec["y"][j].clone();
        options["blank"] = json!(blank == category);
        crate::analytics::calculation(&snap, &options, stop)?
    } else if !c["trace"].is_null() {
        grid(None, &c, p, j)?
    } else {
        let (_, source::Input::Table(t)) = source::read(store, p, src, false, stop)? else {
            bail!("Source changed")
        };
        grid(Some(&t), &c, p, j)?
    };
    if out["unavailable"].is_null() {
        let matches = match (point.as_f64(), calc::number(&out["value"])) {
            (Some(a), Some(b)) => (a - b).abs() <= 1e-12 * a.abs().max(1.0),
            (None, None) => true,
            _ => false,
        };
        ensure!(
            matches,
            "Source values changed. Preview a refresh before inspecting this result."
        );
    } else {
        out["value"] = point.clone();
    }
    out["category"] = json!(category);
    out["series"] = series[j]["name"].clone();
    out["version"] = c["version"].clone();
    out["stale"] = json!(stale);
    calculation::decorate(store, p, src, &mut out)?;
    Ok(out)
}
