//! Produce references for the clipboard. This local RPC never dispatches an
//! MCP tool, creates a job or copies a provider request into the handoff.
use super::*;
use crate::{formats, store::Snapshot};

// The user can select repeated text. Text editors supply the exact starting
// position. Other editors must supply a unique passage on the current revision.
pub(crate) fn locate_text(
    snap: &Snapshot,
    src: &Value,
    excerpt: &str,
    out: &mut Value,
) -> Result<()> {
    let message = "Cannot uniquely locate the selection. Please reselect a more specific passage.";
    let text = excerpt.replace("\r\n", "\n").replace('\r', "\n");
    ensure!(!text.trim().is_empty(), "{message}");
    let mut body = String::new();
    formats::sections::visit(snap.kind, &snap.bytes, &json!({}), |i, line| {
        if i > 1 {
            body.push('\n');
        }
        body.push_str(line);
    })?;
    if snap.kind != "docx" && formats::text(&snap.bytes)?.ends_with(['\n', '\r']) {
        body.push('\n');
    }
    let at = if !src["line"].is_null() || !src["character"].is_null() {
        ensure!(snap.kind != "docx", "{message}");
        let index = |name: &str| {
            src[name]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .and_then(|n| n.checked_sub(1))
                .context(message)
        };
        let line = index("line")?;
        let first = if line == 0 {
            0
        } else {
            body.match_indices('\n').nth(line - 1).context(message)?.0 + 1
        };
        let offset = body[first..]
            .split('\n')
            .next()
            .unwrap_or_default()
            .char_indices()
            .nth(index("character")?)
            .context(message)?
            .0;
        let start = first + offset;
        ensure!(body[start..].starts_with(&text), "{message}");
        start
    } else {
        let start = body.find(&text).context(message)?;
        ensure!(body.rfind(&text) == Some(start), "{message}");
        start
    };
    // A trailing line break doesn't imply access to the following line.
    let visible = text.trim_end_matches('\n');
    let start = 1 + body[..at].matches('\n').count();
    let end = start + visible.matches('\n').count();
    let column = |pos: usize| {
        body[..pos]
            .rsplit('\n')
            .next()
            .unwrap_or_default()
            .chars()
            .count()
    };
    out["unit"] = json!(if snap.kind == "docx" {
        "paragraph"
    } else {
        "line"
    });
    out["range"] = if start == end {
        json!(start.to_string())
    } else {
        json!(format!("{start}:{end}"))
    };
    out["firstCharacter"] = json!(column(at) + 1);
    out["lastCharacter"] = json!(column(at + visible.len()));
    Ok(())
}

fn reference(db: &Store, root: &Path, src: &Value) -> Result<Value> {
    let path = Path::new(required(src, "path")?);
    let rel = path
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .context("File outside the selected connection")?;
    ensure!(files::scoped(root, rel)? == path, "File location changed");
    let snap = db.snapshot(path)?;
    ensure!(
        !snap.conflict && snap.rev == required(src, "revision")?,
        "Source changed. Open the latest file and select it again."
    );
    let mut out = json!({"path":rel,"revision":snap.rev});
    // Treat malformed optional bounds as an error. Silently ignoring one
    // could turn a request for a passage or cell into a whole-file task.
    for key in ["selection", "range", "sheet", "languages"] {
        ensure!(src[key].is_null() || src[key].is_string(), "Invalid {key}");
    }
    let selection = src["selection"].as_str();
    ensure!(
        src["sheet"].is_null() || snap.kind == "xlsx",
        "Choose a worksheet in a workbook"
    );
    ensure!(
        src["languages"].is_null() || snap.pdf.is_some(),
        "Choose OCR languages for a PDF"
    );
    ensure!(
        (src["line"].is_null() && src["character"].is_null())
            || (selection.is_some() && matches!(snap.kind, "md" | "txt")),
        "Choose text at the specified position"
    );
    ensure!(
        selection.is_none() || src["range"].is_null() || snap.pdf.is_some(),
        "Choose a range or a text selection"
    );
    if snap.dataset.is_some() {
        ensure!(
            selection.is_none() && src["range"].is_null(),
            "Use the full dataset for a task"
        );
        out["unit"] = json!("dataset");
    } else if let Some(pdf) = &snap.pdf {
        let range = pdf.range(src)?;
        let languages = crate::pdf::languages(db, src)?;
        out["unit"] = json!("page");
        if src["range"].is_string() {
            out["range"] = src["range"].clone();
        }
        if src["languages"].is_string() {
            out["languages"] = json!(languages.replace('+', ","));
        }
        if let Some(text) = selection {
            let n = *range.start();
            ensure!(src["range"].is_string(), "Please select a PDF page");
            // Look up the actual page. Passing selection to page() would
            // return the input excerpt and defeat the uniqueness check.
            let page = pdf.page(
                n,
                &json!({"languages":src["languages"]}),
                &tokio_util::sync::CancellationToken::new(),
            )?;
            let message = "Cannot identify the selection on this page. Please reselect it.";
            let start = page.text.find(text).context(message)?;
            ensure!(
                !text.trim().is_empty() && page.text.rfind(text) == Some(start),
                "{message}"
            );
            out["firstCharacter"] = json!(page.text[..start].chars().count() + 1);
            out["lastCharacter"] = json!(page.text[..start + text.len()].chars().count());
        }
    } else if matches!(snap.kind, "xlsx" | "csv") {
        ensure!(selection.is_none(), "Choose a cell range");
        if snap.kind == "xlsx" {
            let name = required(src, "sheet")?;
            let book = betteroffice_xlsx::Workbook::open_for_read(&snap.bytes)?;
            formats::table::sheet_id(&book, Some(name))?;
            out["sheet"] = json!(name);
        }
        if let Some(area) = src["range"].as_str() {
            let r = formats::table::range(area)?;
            ensure!(
                r.start.row <= r.end.row && r.start.col <= r.end.col,
                "Invalid range"
            );
            out["range"] = json!(area);
        }
    } else if let Some(text) = selection {
        locate_text(&snap, src, text, &mut out)?;
    } else if src["range"].is_string() {
        let mut count = 0;
        formats::sections::visit(snap.kind, &snap.bytes, src, |_, _| count += 1)?;
        ensure!(count > 0, "Select an existing passage");
        out["range"] = src["range"].clone();
        out["unit"] = json!(if snap.kind == "docx" {
            "paragraph"
        } else {
            "line"
        });
    }
    Ok(out)
}

pub(super) fn prepare(db: &Store, p: &Value) -> Result<Value> {
    let id = required(p, "id")?;
    let g = grant(db, id)?;
    ensure!(
        g["version"] == p["version"],
        "Connection changed. Select it again."
    );
    let root = Path::new(required(&g, "root")?);
    let action = required(p, "action")?;
    ensure!(
        p["view"].is_null() || (p["view"].is_string() && p["project"].is_string()),
        "Choose a project view"
    );
    let mut out = if !p["project"].is_null() {
        ensure!(p["sources"].is_null(), "Select a project or files");
        ensure!(
            g["projects"]
                .as_array()
                .is_some_and(|list| list.contains(&p["project"])),
            "Project not shared with this connection"
        );
        let op = match action {
            "ask" | "summarize" => "project",
            "chart" => "project_create_chart",
            "summary" => "project_update_page",
            "view" => "project_create_view",
            "extract" | "enrich" => "project_layout",
            _ => bail!("Unsupported project action"),
        };
        ensure!(allowed(&g, op), "Project action denied by this connection");
        projects::check_task(db, p, root)?
    } else if action == "organize" {
        ensure!(
            allowed(&g, "status"),
            "File organization denied by this connection"
        );
        let input = p["sources"].as_array().context("Choose source files")?;
        ensure!(
            (1..=12).contains(&input.len()),
            "Choose one to twelve files"
        );
        let mut files = vec![];
        for src in input {
            ensure!(
                src.as_object().is_some_and(|obj| obj
                    .keys()
                    .all(|k| matches!(k.as_str(), "path" | "revision"))),
                "Select whole files for organization"
            );
            let path = Path::new(required(src, "path")?);
            let rel = path
                .strip_prefix(root)
                .ok()
                .and_then(Path::to_str)
                .context("File outside the selected connection")?;
            ensure!(files::scoped(root, rel)? == path, "File location changed");
            let info = db.files(
                "stat",
                &json!({"root":root,"share":id,"shareVersion":p["version"],"path":path}),
            )?;
            ensure!(
                info["conflict"] != true && info["revision"] == required(src, "revision")?,
                "Source changed. Choose the file again."
            );
            files.push(
                json!({"path":rel,"revision":info["revision"],"supported":info["supported"]}),
            );
        }
        json!({"sources":files})
    } else {
        let op = match action {
            "ask" | "summarize" | "compare" | "extract" => "inspect",
            "chart" => "create_chart",
            "transform" | "enrich" => "propose",
            _ => bail!("Unsupported file action"),
        };
        ensure!(allowed(&g, op), "File action denied by this connection");
        let input = p["sources"].as_array().context("Choose the source files")?;
        ensure!(
            (1..=12).contains(&input.len()),
            "Choose one to twelve files"
        );
        ensure!(
            action != "compare" || input.len() >= 2,
            "Choose at least two files"
        );
        let mut paths = std::collections::HashSet::new();
        for src in input {
            ensure!(
                paths.insert(required(src, "path")?),
                "Choose different files"
            );
        }
        let sources = input
            .iter()
            .map(|s| reference(db, root, s))
            .collect::<Result<Vec<_>>>()?;
        json!({"sources":sources})
    };
    ensure!(
        grant(db, id)?["version"] == p["version"],
        "Connection changed. Select it again."
    );
    out["connection"] = g["name"].clone();
    Ok(out)
}
