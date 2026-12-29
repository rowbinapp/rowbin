//! Text selection is a projection, shared by inspection, SQL and model tools.
//! A user-highlighted excerpt can start or end mid-paragraph. Number it from
//! one. Explicit line/paragraph ranges retain the file's original numbering.
use super::{lines, text};
use anyhow::{Context, Result, bail, ensure};
use betteroffice_docx::{Document, get_paragraph_text};
use serde_json::{Value, json};
use std::ops::RangeInclusive;

fn bounds(options: &Value) -> Result<RangeInclusive<usize>> {
    let Some(range) = options["range"].as_str() else {
        return Ok(1..=usize::MAX);
    };
    let (from, to) = range.split_once(':').unwrap_or((range, range));
    let parse = |s: &str| {
        s.trim()
            .parse::<usize>()
            .context("Use a line or paragraph range such as 3:8")
    };
    let (from, to) = (parse(from)?, parse(to)?);
    ensure!(
        from >= 1 && from <= to,
        "Use an increasing range starting at 1 or later"
    );
    Ok(from..=to)
}

pub fn visit(
    kind: &str,
    data: &[u8],
    options: &Value,
    mut record: impl FnMut(usize, &str),
) -> Result<()> {
    if let Some(excerpt) = options["selection"].as_str() {
        ensure!(!excerpt.is_empty(), "Select some text to continue");
        for (i, line) in lines(excerpt).enumerate() {
            record(i + 1, line);
        }
        return Ok(());
    }
    let range = bounds(options)?;
    let skip = *range.start() - 1;
    let take = *range.end() - skip;
    if kind == "docx" {
        let doc = Document::open(data)?;
        for (i, p) in doc
            .paragraphs()
            .into_iter()
            .enumerate()
            .skip(skip)
            .take(take)
        {
            record(i + 1, &get_paragraph_text(p));
        }
    } else {
        for (i, line) in lines(text(data)?).enumerate().skip(skip).take(take) {
            record(i + 1, line);
        }
    }
    Ok(())
}

fn normalized(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

/// Convert the model's excerpt-relative paragraph addresses back to file
/// addresses. Partial Word paragraphs are readable but must never be replaced.
pub fn constrain(kind: &str, data: &[u8], source: &Value, changes: &mut [Value]) -> Result<()> {
    if source["selection"].is_null() && source["range"].is_null() {
        return Ok(());
    }
    ensure!(
        !changes.iter().any(|op| op["type"] == "appendText"),
        "Appending would write outside the selected text. Unpin the selection to append."
    );
    if kind == "docx" {
        let mut range = bounds(source)?;
        let mut offset = 0;
        if let Some(excerpt) = source["selection"].as_str() {
            let doc = Document::open(data)?;
            let paragraphs = doc
                .paragraphs()
                .into_iter()
                .map(get_paragraph_text)
                .collect::<Vec<_>>();
            let selected: Vec<_> = lines(excerpt).collect();
            ensure!(
                !selected.is_empty(),
                "Select complete paragraphs to edit them"
            );
            let mut matches = paragraphs
                .windows(selected.len())
                .enumerate()
                .filter(|(_, parts)| *parts == selected);
            let message = "To edit a Word excerpt, select complete paragraphs that occur together exactly once.";
            offset = matches.next().context(message)?.0;
            ensure!(matches.next().is_none(), "{message}");
            range = 1..=selected.len();
        }
        for change in changes {
            let index = change["paragraph"]
                .as_u64()
                .context("Supply the paragraph number")? as usize;
            ensure!(
                range.contains(&index),
                "Edit is outside the selected paragraphs"
            );
            change["paragraph"] = json!(offset + index);
        }
    } else {
        // Sequential replacements could change the location of a subsequent
        // match, moving it outside the original selection.
        let [change] = changes else {
            bail!("Propose one replacement at a time for a text selection")
        };
        let find = normalized(
            change["find"]
                .as_str()
                .context("Supply the text to replace")?,
        );
        let visible = if let Some(excerpt) = source["selection"].as_str() {
            normalized(excerpt)
        } else {
            let mut part = String::new();
            visit(kind, data, source, |_, line| {
                if !part.is_empty() {
                    part.push('\n');
                }
                part.push_str(line);
            })?;
            part
        };
        ensure!(
            !find.is_empty() && visible.contains(&find),
            "Edit is outside the selected text"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn excerpts_and_physical_line_numbers() -> Result<()> {
        let data = b"private\r\nfirst\r\nsecond\r\nprivate";
        let mut rows = vec![];
        visit("md", data, &json!({"range":"2:3"}), |n, s| {
            rows.push((n, s.to_owned()))
        })?;
        assert_eq!(rows, [(2, "first".into()), (3, "second".into())]);
        let source = json!({"selection":"rst\nsec", "range":"1:99"});
        rows.clear();
        visit("txt", data, &source, |n, s| rows.push((n, s.to_owned())))?;
        assert_eq!(rows, [(1, "rst".into()), (2, "sec".into())]);
        assert!(constrain("txt", data, &source, &mut [json!({"find":"first"})]).is_err());
        constrain("txt", data, &source, &mut [json!({"find":"rst\r\nsec"})])?;
        for bad in ["0", "3:2", "A1", ""] {
            assert!(bounds(&json!({"range":bad})).is_err());
        }
        Ok(())
    }
}
