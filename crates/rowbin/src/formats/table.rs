use super::{Change, text};
use anyhow::{Context, Result, bail, ensure};
use betteroffice_xlsx::{CalculationOptions, CellRange, CellRef, CellValue, SheetId, Workbook};
use serde_json::{Value, json};
use std::borrow::Cow;
pub type Rows = Vec<Vec<String>>;
pub struct Table {
    pub names: Vec<String>,
    pub sheet: String,
    pub rows: Rows,
    pub first_row: usize,
    pub first_col: usize,
    pub delimiter: Option<u8>,
    pub formulas: Vec<Value>,
}
pub fn sheet_id(book: &Workbook, name: Option<&str>) -> Result<SheetId> {
    match name.filter(|s| !s.is_empty()) {
        Some(n) => book
            .sheet_id(n)
            .with_context(|| format!("No worksheet named {n}")),
        None => Ok(SheetId(0)),
    }
}
pub fn addr(s: &str) -> Result<CellRef> {
    CellRef::parse_a1(&s.trim().to_uppercase())
        .map_err(|_| anyhow::anyhow!("Invalid cell address {s}"))
}
pub fn range(s: &str) -> Result<CellRange> {
    let upper = s.trim().to_uppercase();
    if !upper.contains(':') {
        let cell = addr(&upper)?;
        return Ok(CellRange::new(cell, cell));
    }
    CellRange::parse_a1(&upper).map_err(|_| anyhow::anyhow!("Invalid range {s}"))
}
pub fn delimiter(data: &[u8]) -> u8 {
    let mut weights = [0usize; 4];
    let mut quote = false;
    let choices = b",;\t|";
    for &b in data.iter().take(16384) {
        if b == b'"' {
            quote = !quote;
        }
        if quote {
            continue;
        }
        if matches!(b, b'\n' | b'\r') {
            break;
        }
        if let Some(i) = choices.iter().position(|&v| v == b) {
            weights[i] += 1
        }
    }
    let best = weights.iter().max().unwrap();
    choices[weights.iter().position(|v| v == best).unwrap()]
}
pub(crate) fn fits_grid(rows: usize, cols: usize) -> bool {
    rows.saturating_mul(cols) <= 4_000_000 && rows <= 1_048_576 && cols <= 16384
}
fn check_size(rows: usize, cols: usize) -> Result<()> {
    ensure!(
        fits_grid(rows, cols),
        "Select a smaller range for analysis (up to 4 million cells)"
    );
    Ok(())
}
/// The CSV crate skips blank records. Preserve them as empty fields so row
/// numbers agree with the grid, including around quoted embedded newlines.
fn keep_empty_rows(data: &[u8]) -> Cow<'_, [u8]> {
    let mut output = Vec::new();
    let (mut last, mut i, mut start) = (0, 0, 0);
    let mut quoted = false;
    while i < data.len() {
        let b = data[i];
        if b == b'"' {
            quoted = !quoted
        }
        if !quoted && matches!(b, b'\r' | b'\n') {
            if i == start {
                output.extend_from_slice(&data[last..i]);
                output.extend_from_slice(b"\"\"");
                last = i;
            }
            if b == b'\r' && data.get(i + 1) == Some(&b'\n') {
                i += 1
            }
            start = i + 1;
        }
        i += 1;
    }
    if output.is_empty() {
        return Cow::Borrowed(data);
    }
    output.extend_from_slice(&data[last..]);
    Cow::Owned(output)
}
pub fn csv_rows(data: &[u8], sep: u8) -> Result<Rows> {
    let bytes = keep_empty_rows(text(data)?.as_bytes());
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(sep)
        .from_reader(bytes.as_ref());
    let mut rows = Vec::new();
    let mut width = 0;
    for record in reader.records() {
        let record = record?;
        width = width.max(record.len());
        check_size(rows.len() + 1, width)?;
        rows.push(record.iter().map(str::to_owned).collect());
    }
    Ok(rows)
}
pub fn write_csv(
    rows: &Rows,
    sep: u8,
    eol: &[u8],
    bom: bool,
    final_newline: bool,
) -> Result<Vec<u8>> {
    let mut writer = csv::WriterBuilder::new()
        .flexible(true)
        .delimiter(sep)
        .terminator(if eol == b"\r\n" {
            csv::Terminator::CRLF
        } else {
            csv::Terminator::Any(eol[0])
        })
        .from_writer(if bom { vec![239, 187, 191] } else { vec![] });
    for r in rows {
        writer.write_record(r)?;
    }
    let mut bytes = writer.into_inner()?;
    if !final_newline && !rows.is_empty() {
        bytes.truncate(bytes.len() - eol.len());
    }
    Ok(bytes)
}
pub fn edit_csv(data: &[u8], changes: &[Change], review: &mut Vec<Value>) -> Result<Vec<u8>> {
    let sep = delimiter(data);
    let mut rows = csv_rows(data, sep)?;
    let (mut height, mut width) = (rows.len(), rows.iter().map(Vec::len).max().unwrap_or(0));
    let mut updates = Vec::new();
    for change in changes {
        let Change::SetCell {
            cell,
            value,
            sheet: None,
        } = change
        else {
            bail!("Use setCell without a sheet for CSV")
        };
        let at = addr(cell)?;
        height = height.max(at.row as usize + 1);
        width = width.max(at.col as usize + 1);
        check_size(height, width)?;
        updates.push((at, value))
    }
    rows.resize_with(height, Vec::new);
    for (at, value) in updates {
        let row = &mut rows[at.row as usize];
        if row.len() <= at.col as usize {
            row.resize(at.col as usize + 1, String::new())
        }
        let before = std::mem::replace(&mut rows[at.row as usize][at.col as usize], value.clone());
        review.push(json!({"at":at.to_a1(),"before":before,"after":value}));
    }
    write_csv(
        &rows,
        sep,
        if data.windows(2).any(|w| w == b"\r\n") {
            b"\r\n"
        } else if data.contains(&b'\r') && !data.contains(&b'\n') {
            b"\r"
        } else {
            b"\n"
        },
        data.starts_with(b"\xef\xbb\xbf"),
        data.ends_with(b"\n") || data.ends_with(b"\r"),
    )
}
pub fn display(v: &CellValue) -> String {
    match v {
        CellValue::Text { value } => value.clone(),
        CellValue::Number { value } => value.to_string(),
        CellValue::Bool { value } => value.to_string(),
        CellValue::Error { value } => value.as_str().into(),
        CellValue::Empty => String::new(),
    }
}
pub fn read(ext: &str, data: &[u8], options: &Value) -> Result<Table> {
    let requested = options["range"]
        .as_str()
        .filter(|r| !r.is_empty())
        .map(range)
        .transpose()?;
    if ext == "csv" {
        let sep = options["delimiter"]
            .as_str()
            .and_then(|s| s.as_bytes().first())
            .copied()
            .filter(|b| b",;\t|".contains(b))
            .unwrap_or_else(|| delimiter(data));
        let mut rows = csv_rows(data, sep)?;
        let mut first_row = 0;
        let mut first_col = 0;
        if let Some(r) = requested {
            first_row = r.start.row as usize;
            first_col = r.start.col as usize;
            let height = (r.end.row - r.start.row + 1) as usize;
            let width = (r.end.col - r.start.col + 1) as usize;
            rows = rows
                .into_iter()
                .skip(first_row)
                .take(height)
                .map(|r| r.into_iter().skip(first_col).take(width).collect())
                .collect();
        }
        return Ok(Table {
            names: vec![],
            sheet: String::new(),
            rows,
            first_row,
            first_col,
            delimiter: Some(sep),
            formulas: vec![],
        });
    }
    ensure!(ext == "xlsx", "Expected a spreadsheet or CSV");
    let book = Workbook::open_recalculated(data, CalculationOptions::default())?;
    let id = sheet_id(&book, options["sheet"].as_str())?;
    let sheet = book.sheet(id)?;
    let names = book.model().sheets.iter().map(|s| s.name.clone()).collect();
    let range = requested.unwrap_or_else(|| {
        CellRange::new(
            CellRef::new(0, 0),
            sheet
                .used_range()
                .map(|r| r.end)
                .unwrap_or_else(|| CellRef::new(0, 0)),
        )
    });
    let first_row = range.start.row as usize;
    let first_col = range.start.col as usize;
    let height = (range.end.row - range.start.row + 1) as usize;
    let width = (range.end.col - range.start.col + 1) as usize;
    check_size(height, width)?;
    let mut rows = vec![vec![String::new(); width]; height];
    let mut formulas = Vec::new();
    for (at, cell) in sheet.iter_cells() {
        if at.row < range.start.row
            || at.col < range.start.col
            || at.row > range.end.row
            || at.col > range.end.col
        {
            continue;
        }
        rows[at.row as usize - first_row][at.col as usize - first_col] = display(&cell.value);
        if let Some(formula) = &cell.formula
            && formulas.len() < 500
        {
            formulas.push(json!({"cell":at.to_a1(),"formula":formula}));
        }
    }
    Ok(Table {
        names,
        sheet: sheet.name.clone(),
        rows,
        first_row,
        first_col,
        delimiter: None,
        formulas,
    })
}
pub fn inspect(
    ext: &str,
    data: &[u8],
    params: &Value,
    offset: usize,
    limit: usize,
    query: &str,
) -> Result<Value> {
    let t = read(ext, data, params)?;
    let mut matched = 0;
    let mut result = vec![];
    let columns = t.rows.iter().map(Vec::len).max().unwrap_or(0);
    let window = columns.min(256);
    let limit = limit.min(32_768 / window.max(1));
    for (i, row) in t.rows.iter().enumerate() {
        if !query.is_empty() && !row.iter().any(|s| s.to_lowercase().contains(query)) {
            continue;
        }
        if matched >= offset && result.len() < limit {
            let cells: Vec<_> = row
                .iter()
                .take(window)
                .map(|s| s.chars().take(4096).collect::<String>())
                .collect();
            result.push(json!({"row":t.first_row+i+1,"cells":cells}));
        }
        matched += 1;
    }
    Ok(
        json!({"sheet":t.sheet,"sheets":t.names,"total":t.rows.len(),"offset":offset,"matched":matched,"columns":columns,
      "firstColumn":t.first_col+1,"delimiter":t.delimiter.map(|x|(x as char).to_string()),"rows":result,"formulas":t.formulas}),
    )
}
