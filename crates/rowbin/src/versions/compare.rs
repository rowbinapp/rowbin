//! Compare semantic content while retaining complete bytes for restoration.
use crate::formats::{self, address, sections, table};
use anyhow::{Result, ensure};
use betteroffice_xlsx::Workbook;
use serde_json::{Value, json};
use similar::{Algorithm, DiffTag, capture_diff_slices_deadline};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};

struct Page {
    offset: usize,
    limit: usize,
    count: usize,
    changes: Vec<Value>,
}
fn excerpt(text: &str) -> String {
    if text.len() <= 4096 {
        return text.to_owned();
    }
    format!("{}…", text.chars().take(1024).collect::<String>())
}
impl Page {
    fn push(&mut self, at: impl FnOnce() -> String, before: Option<&str>, after: Option<&str>) {
        if before == after {
            return;
        }
        if self.count >= self.offset && self.changes.len() < self.limit {
            self.changes.push(
                json!({"at":at(),"before":before.map(excerpt),"after":after.map(excerpt),
                "clipped":([before,after].into_iter().flatten().any(|s|s.len()>4096))}),
            );
        }
        self.count += 1;
    }
}
fn lines(kind: &str, data: &[u8]) -> Result<Vec<String>> {
    let mut out = vec![];
    sections::visit(kind, data, &Value::Null, |_, line| {
        if out.len() <= 1_000_000 {
            out.push(line.to_string())
        }
    })?;
    ensure!(
        out.len() <= 1_000_000,
        "This document is too large to compare. Save a copy to inspect it."
    );
    Ok(out)
}
fn documents(kind: &str, before: &[u8], after: &[u8], page: &mut Page) -> Result<()> {
    let a = lines(kind, before)?;
    let b = lines(kind, after)?;
    let unit = if kind == "docx" { "Paragraph" } else { "Line" };
    for op in capture_diff_slices_deadline(
        Algorithm::Myers,
        &a,
        &b,
        Some(Instant::now() + Duration::from_secs(2)),
    ) {
        let (tag, old, new) = op.as_tag_tuple();
        if tag == DiffTag::Equal {
            continue;
        }
        for i in 0..old.len().max(new.len()) {
            let from = (i < old.len()).then(|| a[old.start + i].as_str());
            let to = (i < new.len()).then(|| b[new.start + i].as_str());
            let pos = if to.is_some() {
                new.start + i + 1
            } else {
                old.start + i + 1
            };
            page.push(|| format!("{unit} {pos}"), from, to);
        }
    }
    Ok(())
}
fn csv(before: &[u8], after: &[u8], page: &mut Page) -> Result<()> {
    let a = table::csv_rows(before, table::delimiter(before))?;
    let b = table::csv_rows(after, table::delimiter(after))?;
    for r in 0..a.len().max(b.len()) {
        let left = a.get(r).map(Vec::as_slice).unwrap_or_default();
        let right = b.get(r).map(Vec::as_slice).unwrap_or_default();
        for c in 0..left.len().max(right.len()) {
            page.push(
                || address(r, c),
                left.get(c).map(String::as_str),
                right.get(c).map(String::as_str),
            )
        }
    }
    Ok(())
}
fn cells(book: &Workbook, name: &str) -> Result<BTreeMap<(u32, u32), String>> {
    let mut values = BTreeMap::new();
    if let Some(id) = book.sheet_id(name) {
        for (at, cell) in book.sheet(id)?.iter_cells() {
            let text = table::display(&cell.value);
            let rendered = match &cell.formula {
                Some(formula) => format!(
                    "={}{}",
                    formula.trim_start_matches('='),
                    if text.is_empty() {
                        String::new()
                    } else {
                        format!(" → {text}")
                    }
                ),
                None if text.is_empty() => continue,
                None => text,
            };
            ensure!(
                values.len() < 4_000_000,
                "Worksheet is too large to compare"
            );
            values.insert((at.row, at.col), rendered);
        }
    }
    Ok(values)
}
fn workbook(before: &[u8], after: &[u8], page: &mut Page) -> Result<()> {
    let a = Workbook::open_for_read(before)?;
    let b = Workbook::open_for_read(after)?;
    let names: BTreeSet<_> = a
        .model()
        .sheets
        .iter()
        .chain(&b.model().sheets)
        .map(|s| s.name.as_str())
        .collect();
    for name in names {
        let mut left = cells(&a, name)?;
        let right = cells(&b, name)?;
        if a.sheet_id(name).is_none() || b.sheet_id(name).is_none() {
            page.push(
                || "Worksheet".into(),
                a.sheet_id(name).map(|_| name),
                b.sheet_id(name).map(|_| name),
            );
        }
        for ((r, c), value) in right {
            let previous = left.remove(&(r, c));
            page.push(
                || format!("{name}!{}", address(r as usize, c as usize)),
                previous.as_deref(),
                Some(&value),
            );
        }
        for ((r, c), value) in left {
            page.push(
                || format!("{name}!{}", address(r as usize, c as usize)),
                Some(&value),
                None,
            );
        }
    }
    Ok(())
}
pub fn diff(kind: &str, before: &[u8], after: &[u8], opts: &Value) -> Result<Value> {
    let mut page = Page {
        offset: opts["offset"].as_u64().unwrap_or(0) as usize,
        limit: opts["limit"].as_u64().unwrap_or(100).clamp(1, 200) as usize,
        count: 0,
        changes: vec![],
    };
    if before != after {
        formats::preflight(kind, before)?;
        formats::preflight(kind, after)?;
        match kind {
            "csv" => csv(before, after, &mut page)?,
            "xlsx" => workbook(before, after, &mut page)?,
            _ => documents(kind, before, after, &mut page)?,
        }
    }
    Ok(
        json!({"changes":page.changes,"total":page.count,"offset":page.offset,"identical":before==after,"kind":kind}),
    )
}
