//! File codecs shared by the editor, headless commands and agent tools.
mod chart;
mod package;
pub mod sections;
pub mod table;

use anyhow::{Context, Result, bail, ensure};
use betteroffice_docx::{Document, get_paragraph_text};
use betteroffice_xlsx::{CalculationOptions, CellInput, CellRef, Workbook};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

pub const MAX_FILE: usize = 64 * 1024 * 1024;
pub fn kind(path: &Path) -> Result<&'static str> {
    Ok(
        match path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "csv" | "tsv" => "csv",
            "parquet" => "parquet",
            "txt" => "txt",
            "md" | "markdown" => "md",
            "xlsx" => "xlsx",
            "docx" => "docx",
            "pdf" => "pdf",
            _ => {
                bail!("Supported formats are PDF, DOCX, XLSX, Markdown, text, CSV/TSV and Parquet")
            }
        },
    )
}
/// Headless inspect, query and proposal requests also parse arbitrary local
/// documents. Check the archive before handing any of them to an Office codec.
pub(crate) fn preflight(ext: &str, data: &[u8]) -> Result<()> {
    ensure!(
        data.len() <= MAX_FILE,
        "Files larger than 64 MiB are unsupported"
    );
    match ext {
        "docx" => package::check(data, "word/document.xml"),
        "xlsx" => package::check(data, "xl/workbook.xml"),
        "csv" | "md" | "txt" => text(data).map(|_| ()),
        _ => bail!("Unsupported type"),
    }
}
pub fn validate(ext: &str, data: &[u8]) -> Result<()> {
    preflight(ext, data)?;
    match ext {
        "docx" => {
            Document::open(data)?;
        }
        "xlsx" => {
            Workbook::open_for_read(data)?;
        }
        _ => {}
    }
    Ok(())
}
pub fn blank(ext: &str) -> Result<Vec<u8>> {
    match ext {
        "docx" | "xlsx" => package::blank(ext),
        "csv" => Ok(b"Column 1,Column 2,Column 3\n,,\n".to_vec()),
        "md" | "txt" => Ok(Vec::new()),
        _ => bail!("Unsupported type"),
    }
}
pub fn text(data: &[u8]) -> Result<&str> {
    let s = std::str::from_utf8(data).context("Choose a UTF-8 encoded text file")?;
    ensure!(!s.contains('\0'), "This file contains binary data");
    Ok(s.strip_prefix('\u{feff}').unwrap_or(s))
}

pub fn lines(input: &str) -> impl Iterator<Item = &str> {
    // Recognize CR, LF and CRLF without treating a final terminator as a new line.
    input.split_terminator('\n').flat_map(|line| {
        let line = line.strip_suffix('\r').unwrap_or(line);
        line.split('\r')
    })
}

pub fn inspect(ext: &str, data: &[u8], params: &Value) -> Result<Value> {
    let start = params["offset"].as_u64().unwrap_or(0) as usize;
    let count = params["limit"].as_u64().unwrap_or(80).clamp(1, 500) as usize;
    let query = params["search"].as_str().unwrap_or("").to_lowercase();
    match ext {
        "xlsx" | "csv" => table::inspect(ext, data, params, start, count, &query),
        "docx" | "txt" | "md" => {
            let mut rows = Vec::new();
            let mut total = 0;
            let mut matched = 0;
            sections::visit(ext, data, params, |index, s| {
                total += 1;
                if !query.is_empty() && !s.to_lowercase().contains(&query) {
                    return;
                }
                if matched >= start && rows.len() < count {
                    rows.push(json!({"index":index,"text":s.chars().take(8000).collect::<String>(),"truncated":s.chars().count()>8000}));
                }
                matched += 1;
            })?;
            Ok(
                json!({"total":total,"matched":matched,"offset":start,"unit":if ext=="docx"{"paragraph"}else{"line"},"sections":rows}),
            )
        }
        _ => bail!("Unsupported format"),
    }
}

/// All addresses are bound to a specific content revision by the proposal store.
/// Paragraphs and spreadsheet rows use the numbers the user sees (one based).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    AppendText {
        value: String,
    },
    ReplaceText {
        find: String,
        value: String,
    },
    ReplaceParagraph {
        paragraph: usize,
        value: String,
    },
    SetCell {
        #[serde(default)]
        sheet: Option<String>,
        cell: String,
        value: String,
    },
    AddChart {
        #[serde(default)]
        sheet: Option<String>,
        range: String,
        title: String,
        #[serde(rename = "chartType")]
        chart_type: String,
    },
}
pub fn apply(ext: &str, data: &[u8], changes: &[Change]) -> Result<(Vec<u8>, Vec<Value>)> {
    ensure!(
        !changes.is_empty() && changes.len() <= 10000,
        "Use 1 to 10,000 changes per proposal"
    );
    let mut review = Vec::new();
    let bytes = match ext {
        "md" | "txt" => {
            let mut body = text(data)?.to_owned();
            let eol = if body.contains("\r\n") {
                "\r\n"
            } else if body.contains('\r') && !body.contains('\n') {
                "\r"
            } else {
                "\n"
            };
            let normalize = |s: &str| {
                s.replace("\r\n", "\n")
                    .replace('\r', "\n")
                    .replace('\n', eol)
            };
            for change in changes {
                if let Change::AppendText { value } = change {
                    ensure!(!value.is_empty(), "Enter some text to append");
                    let value = normalize(value);
                    body.push_str(&value);
                    review.push(json!({"at":"End of file","before":"","after":value}));
                    continue;
                }
                let Change::ReplaceText { find, value } = change else {
                    bail!("Use replaceText or appendText for text files")
                };
                let find = normalize(find);
                let value = normalize(value);
                ensure!(
                    !find.is_empty()
                        && body.contains(&find)
                        && body.find(&find) == body.rfind(&find),
                    "The text must match exactly once. Include more context."
                );
                let line = body[..body.find(&find).unwrap()].matches(eol).count() + 1;
                review.push(json!({"at":format!("Line {line}"),"before":find,"after":value}));
                body = body.replacen(&find, &value, 1);
            }
            if data.starts_with(b"\xef\xbb\xbf") {
                body.insert(0, '\u{feff}')
            }
            body.into_bytes()
        }
        "docx" => {
            let mut doc = Document::open(data)?;
            let mut additions = vec![];
            for change in changes {
                if let Change::AppendText { value } = change {
                    ensure!(!value.is_empty(), "Enter some text to append");
                    let value = value.replace("\r\n", "\n").replace('\r', "\n");
                    review.push(json!({"at":"End of document","before":"","after":value}));
                    additions.push(value);
                    continue;
                }
                let Change::ReplaceParagraph { paragraph, value } = change else {
                    bail!("Use replaceParagraph or appendText for DOCX")
                };
                let index = paragraph.checked_sub(1).context("Paragraphs start at 1")?;
                let old =
                    get_paragraph_text(doc.paragraphs().get(index).context("Missing paragraph")?);
                doc.replace_paragraph_text_at(index, value)?;
                review.push(
                    json!({"at":format!("Paragraph {paragraph}"),"before":old,"after":value}),
                );
            }
            let bytes = doc.save()?;
            if additions.is_empty() {
                bytes
            } else {
                let text = additions.join("\n");
                ensure!(
                    text.split('\n').count() <= 1024,
                    "Append up to 1,024 paragraphs at a time"
                );
                package::append_word(&bytes, &text)?
            }
        }
        "csv" => table::edit_csv(data, changes, &mut review)?,
        "xlsx" => {
            let mut book = Workbook::open(data)?;
            let mut pending = BTreeMap::<u32, Vec<CellInput>>::new();
            let mut charts = vec![];
            for change in changes {
                match change {
                    Change::SetCell { sheet, cell, value } => {
                        let id = table::sheet_id(&book, sheet.as_deref())?;
                        let at = table::addr(cell)?;
                        let old = book.cell(id, at)?.input;
                        review.push(json!({"at":format!("{}!{}",book.sheet(id)?.name,at.to_a1()),"before":old,"after":value}));
                        pending.entry(id.0).or_default().push(CellInput {
                            cell: at,
                            input: value.clone(),
                        });
                    }
                    Change::AddChart {
                        sheet,
                        range,
                        title,
                        chart_type,
                    } => {
                        let id = table::sheet_id(&book, sheet.as_deref())?;
                        let name = book.sheet(id)?.name.clone();
                        review.push(json!({"at":format!("{name}!{range}"),"before":"","after":format!("{chart_type} chart · {title}")}));
                        charts.push((name, range, title, chart_type));
                    }
                    _ => bail!("Use setCell or addChart for XLSX"),
                }
            }
            let mut out = data.to_vec();
            if !pending.is_empty() {
                for (id, edits) in pending {
                    book.edit_cells(
                        betteroffice_xlsx::SheetId(id),
                        &edits,
                        CalculationOptions::default(),
                    )?;
                }
                let (saved, warnings) = book.save_with_warnings()?;
                ensure!(
                    warnings.is_empty(),
                    "Workbook reported a save warning: {warnings:?}"
                );
                out = saved;
            }
            for (name, range, title, kind) in charts {
                out = chart::insert(&out, &name, range, title, kind)?;
            }
            out
        }
        _ => bail!("Unsupported edit"),
    };
    validate(ext, &bytes)?;
    guard(ext, data, &bytes)?;
    Ok((bytes, review))
}

pub fn address(row: usize, col: usize) -> String {
    CellRef::new(row as u32, col as u32).to_a1()
}

#[cfg(test)]
mod tests;
pub use package::guard;
