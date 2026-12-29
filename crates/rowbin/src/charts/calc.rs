//! Map columns to series in Rust. Neither the renderer nor a provider can
//! submit values. Blanks stay gaps and aggregate means use non-empty cells.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
pub struct Data {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}
pub(super) fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse::<f64>().ok())
        .filter(|x| x.is_finite())
}
fn blank(v: &Value) -> bool {
    v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty())
}
pub(super) fn label(v: &Value, missing: &str) -> String {
    if blank(v) {
        missing.into()
    } else if let Some(s) = v.as_str() {
        s.to_owned()
    } else {
        v.to_string()
    }
}
fn name(s: &Value, key: &str, default: &str) -> Result<String> {
    let value = if s[key].is_null() {
        default
    } else {
        s[key].as_str().context("Expected a chart label")?
    }
    .trim();
    ensure!(
        value.chars().count() <= 256 && !value.chars().any(char::is_control),
        "Use a shorter chart label without control characters"
    );
    Ok(value.into())
}
#[derive(Clone, Default)]
struct Bucket {
    total: f64,
    n: u64,
    min: f64,
    max: f64,
}
impl Bucket {
    fn add(&mut self, x: f64) {
        if self.n == 0 {
            self.min = x;
            self.max = x;
        }
        self.n += 1;
        self.min = self.min.min(x);
        self.max = self.max.max(x);
        self.total += x;
    }
    fn value(&self, op: &str) -> Result<Option<f64>> {
        if self.n == 0 {
            return Ok(None);
        }
        let v = match op {
            "min" => self.min,
            "max" => self.max,
            "average" => self.total / self.n as f64,
            _ => self.total,
        };
        ensure!(v.is_finite(), "These values exceed the numeric range");
        Ok(Some(v))
    }
}
impl Data {
    fn index(&self, key: &str) -> Result<usize> {
        self.columns
            .iter()
            .position(|c| c == key)
            .with_context(|| format!("Choose an existing column instead of “{key}”"))
    }
    // Prefer a meaningful grouping over e.g. a column of unique invoice IDs.
    // Stop counting early on long, high-cardinality columns.
    fn category(&self, observed: &[(bool, bool)]) -> &str {
        let register = self.columns.first().is_some_and(|c| c == "_id")
            && self.columns.get(1).is_some_and(|c| c == "document");
        let candidates = self.columns.iter().enumerate().filter(|(i, c)| {
            !c.starts_with('_') && !(register && *c == "document") && observed[*i] == (true, false)
        });
        let mut fallback = None;
        let mut single = None;
        for (i, c) in candidates {
            if self.rows.len() <= 100 {
                return c;
            }
            let mut distinct = HashSet::new();
            for row in &self.rows {
                let v = row.get(i).unwrap_or(&Value::Null);
                if !blank(v) && distinct.insert(v) && distinct.len() > 100 {
                    break;
                }
            }
            match distinct.len() {
                0 | 1 => {
                    single.get_or_insert(c);
                }
                2..=100 => return c,
                _ => {
                    fallback.get_or_insert(c);
                }
            }
        }
        single
            .or(fallback)
            .or_else(|| self.columns.iter().find(|c| !c.starts_with('_')))
            .unwrap_or(&self.columns[0])
    }

    fn missing_label(&self, i: usize) -> String {
        let labels: HashSet<_> = self
            .rows
            .iter()
            .filter_map(|r| r.get(i)?.as_str())
            .collect();
        for n in 0.. {
            let label = match n {
                0 => "Unassigned".to_string(),
                1 => "(Blank)".to_string(),
                _ => format!("(Blank {n})"),
            };
            if !labels.contains(label.as_str()) {
                return label;
            }
        }
        unreachable!()
    }

    pub fn plot(&self, input: &Value) -> Result<Value> {
        self.plot_rows(input, false)
    }
    pub(super) fn plot_rows(&self, input: &Value, precounted: bool) -> Result<Value> {
        ensure!(
            !self.rows.is_empty() && !self.columns.is_empty(),
            "Choose a table with headers and at least one row"
        );
        ensure!(self.columns.len() <= 1000, "Select at most 1,000 columns");
        let mut names = std::collections::HashSet::new();
        ensure!(
            self.columns
                .iter()
                .all(|c| !c.trim().is_empty() && names.insert(c)),
            "Use distinct column names or SQL aliases"
        );
        let mut observed = vec![(false, true); self.columns.len()];
        for row in &self.rows {
            for (v, (present, valid)) in row.iter().zip(&mut observed) {
                if !blank(v) {
                    *present = true;
                    if number(v).is_none() {
                        *valid = false;
                    }
                }
            }
        }
        let numeric: Vec<_> = self
            .columns
            .iter()
            .zip(&observed)
            .filter_map(|(h, t)| (*t == (true, true)).then_some(h.as_str()))
            .collect();
        let x = if input["x"].is_null() {
            self.category(&observed)
        } else {
            input["x"].as_str().context("Choose a category column")?
        };
        let category = self.index(x)?;
        let suggested = numeric
            .iter()
            .copied()
            .find(|v| *v != x && !v.starts_with('_'));
        let default_type = if matches!(
            x.to_lowercase().as_str(),
            "month" | "date" | "year" | "week" | "day" | "quarter" | "time"
        ) {
            "line"
        } else if self.rows.len() > 10 {
            "bar"
        } else {
            "column"
        };
        let kind = name(input, "type", default_type)?;
        ensure!(
            matches!(kind.as_str(), "line" | "column" | "bar" | "pie"),
            "Unknown chart type"
        );
        let sort = name(input, "sort", "source")?;
        ensure!(
            matches!(sort.as_str(), "source" | "label" | "valueAsc" | "valueDesc"),
            "Choose a sort order"
        );
        let op = name(
            input,
            "aggregation",
            if input["y"].is_null() && suggested.is_none() {
                "count"
            } else if self.rows.len() > 100 || kind == "pie" {
                "sum"
            } else {
                "none"
            },
        )?;
        ensure!(
            matches!(
                op.as_str(),
                "none" | "count" | "sum" | "average" | "min" | "max"
            ),
            "Choose an aggregation"
        );
        let count = op == "count";
        let fields = if count {
            vec![]
        } else if input["y"].is_null() {
            suggested.into_iter().collect()
        } else if let Some(s) = input["y"].as_str() {
            vec![s]
        } else {
            input["y"]
                .as_array()
                .context("Choose value columns")?
                .iter()
                .map(|v| v.as_str().context("Choose value column names"))
                .collect::<Result<Vec<_>>>()?
        };
        ensure!(
            count || (1..=16).contains(&fields.len()),
            "Select one to sixteen numeric columns or count records"
        );
        ensure!(
            kind != "pie" || fields.len() <= 1,
            "Pie charts need a single measure"
        );
        let mut indices = vec![];
        for f in &fields {
            let i = self.index(f)?;
            ensure!(
                !indices.contains(&i) && numeric.contains(f),
                "Use distinct numeric columns. Check {f} for missing or invalid values."
            );
            indices.push(i);
        }
        let titles = if count { vec!["Count"] } else { fields.clone() };
        let measure = if count {
            "Count".to_string()
        } else {
            fields.join(", ")
        };
        let title = name(input, "title", &format!("{measure} by {x}"))?;
        ensure!(!title.is_empty(), "Give the chart a title");
        let spec = json!({"type":kind,"aggregation":op,"sort":sort,"x":x,"y":fields,"title":title,
            "xTitle":name(input,"xTitle",x)?,"yTitle":name(input,"yTitle",&measure)?});
        let mut rows: Vec<(String, Vec<Bucket>)> = vec![];
        let mut groups = HashMap::new();
        let missing = self.missing_label(category);
        for row in &self.rows {
            let key = label(row.get(category).unwrap_or(&Value::Null), &missing);
            ensure!(key.len() <= 2048, "Use a shorter category label");
            let mut push = || {
                let index = rows.len();
                rows.push((key.clone(), vec![Bucket::default(); titles.len()]));
                index
            };
            let n = if op == "none" {
                push()
            } else {
                *groups.entry(key.clone()).or_insert_with(push)
            };
            ensure!(
                rows.len() <= 10000,
                "More than 10,000 categories. Group or filter the data."
            );
            let values = &mut rows[n].1;
            if count {
                values[0].add(if precounted {
                    row.last().and_then(number).context("Missing group count")?
                } else {
                    1.0
                })
            } else {
                for (idx, y) in indices.iter().zip(values) {
                    if let Some(n) = row.get(*idx).and_then(number) {
                        y.add(n);
                    }
                }
            }
        }
        let mut values = Vec::with_capacity(rows.len());
        for (label, row) in rows {
            let points = row
                .iter()
                .map(|v| v.value(&op))
                .collect::<Result<Vec<_>>>()?;
            values.push((label, points));
        }
        ensure!(
            titles.len() * values.len() <= 40000,
            "Too many points. Group or filter the data."
        );
        match sort.as_str() {
            "valueAsc" | "valueDesc" => values.sort_by(|a, b| match (a.1[0], b.1[0]) {
                (Some(x), Some(y)) if sort == "valueDesc" => y.total_cmp(&x),
                (Some(x), Some(y)) => x.total_cmp(&y),
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, None) => std::cmp::Ordering::Equal,
            }),
            "label" => values.sort_by(|a, b| a.0.cmp(&b.0)),
            _ => (),
        }
        if kind == "pie" {
            let sum: f64 = values.iter().map(|r| r.1[0].unwrap_or_default()).sum();
            ensure!(
                values.len() <= 48
                    && values.iter().all(|r| r.1[0].is_some_and(|n| n >= 0.0))
                    && sum.is_finite()
                    && sum > 0.0,
                "Pie charts need up to 48 nonnegative values with a positive total"
            );
        }
        let labels: Vec<_> = values.iter().map(|r| &r.0).collect();
        let series:Vec<_>=titles.iter().enumerate().map(|(i,field)|json!({"name":field,"values":values.iter().map(|v|v.1[i]).collect::<Vec<_>>()})).collect();
        Ok(
            json!({"missingLabel":missing,"spec":spec,"columns":self.columns,"numeric":numeric,"data":{"labels":labels,"series":series,"inputRows":self.rows.len()}}),
        )
    }
}
