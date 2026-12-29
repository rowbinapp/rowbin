//! Aggregate all matching rows in the worker. Only bounded chart points
//! cross into the existing visualization and review pipeline.
use super::{Schema, engine::read, sql::ident};
use anyhow::{Context, Result, bail, ensure};
use duckdb::Connection;
use serde_json::{Value, json};

pub(super) fn summarize(
    db: &Connection,
    schema: &Schema,
    spec: &Value,
    filter: &str,
) -> Result<Value> {
    let columns = &schema.columns;
    let numeric: Vec<_> = columns
        .iter()
        .enumerate()
        .filter(|(i, _)| schema.numeric(*i))
        .map(|(_, c)| c.as_str())
        .collect();
    let x = if let Some(key) = spec["x"].as_str() {
        schema.index(key)?;
        key
    } else {
        // Avoid picking an identifier as the grouping field if a category exists.
        let candidates: Vec<_> = columns
            .iter()
            .filter(|c| !numeric.contains(&c.as_str()))
            .take(16)
            .collect();
        let mut chosen = candidates.first().copied().unwrap_or(&columns[0]);
        if candidates.len() > 1 {
            let counts = candidates
                .iter()
                .map(|k| format!("approx_count_distinct({})", ident(k)))
                .collect::<Vec<_>>()
                .join(",");
            let (_, rows, _) = read(db, &format!("SELECT {counts} FROM data {filter}"), 1)?;
            if let Some(i) = rows[0]
                .iter()
                .position(|v| matches!(v.as_u64(), Some(2..=100)))
            {
                chosen = candidates[i];
            }
        }
        chosen.as_str()
    };
    let suggested = numeric.iter().copied().find(|c| *c != x);
    let op = spec["aggregation"]
        .as_str()
        .unwrap_or(if suggested.is_some() { "sum" } else { "count" });
    let func = match op {
        "none" => "",
        "count" => "count",
        "average" => "avg",
        "min" | "max" | "sum" => op,
        _ => bail!("Choose an aggregation"),
    };
    let y = if op == "count" {
        vec![]
    } else if let Some(k) = spec["y"].as_str() {
        vec![k]
    } else if let Some(v) = spec["y"].as_array() {
        v.iter()
            .map(|k| k.as_str().context("Expected a numeric column name"))
            .collect::<Result<Vec<_>>>()?
    } else {
        suggested.into_iter().collect()
    };
    ensure!(
        op == "count" || (1..=16).contains(&y.len()),
        "Choose numeric columns or count rows"
    );
    let mut keys = vec![x];
    let mut vals = vec![ident(x)];
    for &key in &y {
        ensure!(
            numeric.contains(&key) && !keys.contains(&key),
            "Choose distinct numeric columns"
        );
        keys.push(key);
        vals.push(format!("{func}({})", ident(key)));
    }
    let group = if op == "none" {
        vals.push("1".into());
        ""
    } else {
        vals.push("count(*)".into());
        "GROUP BY 1 ORDER BY min(_row)"
    };
    let (_, mut rows, truncated) = read(
        db,
        &format!(
            "SELECT {} FROM data {filter} {group} LIMIT 10001",
            vals.join(",")
        ),
        10000,
    )?;
    ensure!(
        !truncated,
        "Too many chart points. Choose a different grouping column or aggregate with SQL."
    );
    let mut total = 0;
    for row in &mut rows {
        let n = row
            .last()
            .and_then(Value::as_u64)
            .context("Invalid row count")?;
        total += n;
        if op != "count" {
            row.pop();
        }
    }
    let mut resolved = if spec.is_object() {
        spec.clone()
    } else {
        json!({})
    };
    resolved["x"] = json!(x);
    resolved["y"] = json!(y);
    resolved["aggregation"] = json!(op);
    Ok(json!({"keys":keys,"rows":rows,"numeric":numeric,"spec":resolved,"total":total}))
}
