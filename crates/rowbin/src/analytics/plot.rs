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
    if op == "sum" {
        vals.extend(y.iter().map(|k| format!("count({})", ident(k))));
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
    let mut groups = vec![];
    for row in &mut rows {
        let n = row
            .last()
            .and_then(Value::as_u64)
            .context("Invalid row count")?;
        total += n;
        if op == "sum" {
            let counts = row.drain(1 + y.len()..1 + 2 * y.len()).collect::<Vec<_>>();
            groups.push(json!([row[0], n, counts, &row[1..1 + y.len()]]));
        } else if op == "count" {
            groups.push(json!([row[0], n, [n], [n]]));
        }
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
    Ok(
        json!({"groups":groups,"keys":keys,"rows":rows,"numeric":numeric,"spec":resolved,"total":total}),
    )
}

// Apply the chart's generated predicate in the worker. Compute counts over
// the whole selection before paging, preserving exact DuckDB decimals.
pub(super) fn calculation(
    db: &Connection,
    schema: &Schema,
    p: &Value,
    filter: &str,
) -> Result<Value> {
    use super::sql::literal;
    let (offset, limit, section) = crate::calculation::page(p)?;
    let measure = p["sum"].as_str();
    let name = measure
        .or(p["group"].as_str())
        .unwrap_or(&schema.columns[0]);
    let column = schema.index(name)?;
    let y = if let Some(key) = measure {
        ensure!(schema.numeric(column), "Choose a numeric column");
        ident(key)
    } else {
        "1".into()
    };
    let predicate = filter.strip_prefix("WHERE ").unwrap_or("TRUE");
    let group = if let Some(key) = p["group"].as_str() {
        schema.index(key)?;
        let x = ident(key);
        let category = crate::store::required(p, "category")?;
        if p["blank"] == true {
            format!("WHERE {x} IS NULL OR trim(CAST({x} AS VARCHAR))=''")
        } else {
            // Compare using the column type, not a formatted axis label.
            format!("WHERE {x}={}", literal(category))
        }
    } else {
        String::new()
    };
    let base = format!(
        "WITH entries AS (SELECT _row AS n, {y} AS amount, CASE WHEN ({predicate}) IS NOT TRUE THEN 'filtered' WHEN {y} IS NULL THEN 'review' ELSE 'included' END AS status FROM data {group})"
    );
    let (_, items, _) = read(
        db,
        &format!(
            "{base} SELECT count(*) FILTER (status='included'),count(*) FILTER (status='review'),count(*) FILTER (status='filtered'),sum(amount) FILTER (status='included') FROM entries"
        ),
        1,
    )?;
    let row = &items[0];
    let counts = json!({"included":row[0],"review":row[1],"filtered":row[2]});
    let (clause, total) = if section == "all" {
        (
            String::new(),
            row[..3].iter().filter_map(Value::as_u64).sum::<u64>(),
        )
    } else {
        (
            format!("WHERE status={}", literal(section)),
            counts[section].as_u64().unwrap_or_default(),
        )
    };
    let (_, rows, _) = read(
        db,
        &format!(
            "{base} SELECT n,amount,status FROM entries {clause} ORDER BY n LIMIT {limit} OFFSET {offset}"
        ),
        limit,
    )?;
    let has_more = offset.saturating_add(rows.len() as u64) < total;
    let values=rows.iter().map(|v|json!({"row":v[0],"column":column,"name":format!("Row {}",v[0]),"value":v[1],"section":v[2],
        "reason":match v[2].as_str(){Some("review")=>"Missing value",Some("filtered")=>"Search filter",_=>""}})).collect::<Vec<_>>();
    Ok(
        json!({"operation":if measure.is_some(){"sum"}else{"count"},"measure":measure,"value":if measure.is_some(){&row[3]}else{&row[0]},"counts":counts,"items":values,"offset":offset,"hasMore":has_more}),
    )
}
