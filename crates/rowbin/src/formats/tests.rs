use super::package::{part, rewrite};
use super::*;
#[test]
fn edits_round_trip_in_all_formats() -> Result<()> {
    for ext in ["txt", "md"] {
        let (out, _) = apply(
            ext,
            b"\xef\xbb\xbfHello\r\nworld",
            &[Change::ReplaceText {
                find: "Hello".into(),
                value: "Hey".into(),
            }],
        )?;
        assert_eq!(out, b"\xef\xbb\xbfHey\r\nworld");
    }
    let (out, _) = apply(
        "csv",
        b"One;Two\r\n\"a;b\";03\r\n",
        &[Change::SetCell {
            cell: "B2".into(),
            value: "004".into(),
            sheet: None,
        }],
    )?;
    assert_eq!(out, b"One;Two\r\n\"a;b\";004\r\n");
    let doc = blank("docx")?;
    let (doc, _) = apply(
        "docx",
        &doc,
        &[Change::ReplaceParagraph {
            paragraph: 1,
            value: "Hello 世界".into(),
        }],
    )?;
    assert_eq!(
        inspect("docx", &doc, &json!({}))?["sections"][0]["text"],
        "Hello 世界"
    );
    Ok(())
}
#[test]
fn workbook_charts_and_formulas_survive() -> Result<()> {
    let x = blank("xlsx")?;
    let data = [
        ("A1", "Month"),
        ("B1", "Orders"),
        ("A2", "January"),
        ("B2", "3"),
        ("A3", "February"),
        ("B3", "=B2*4"),
    ];
    let mut ops: Vec<_> = data
        .iter()
        .map(|(cell, value)| Change::SetCell {
            cell: cell.to_string(),
            value: value.to_string(),
            sheet: None,
        })
        .collect();
    ops.push(Change::AddChart {
        sheet: None,
        range: "A1:B3".into(),
        title: "Orders & revenue".into(),
        chart_type: "line".into(),
    });
    let (out, _) = apply("xlsx", &x, &ops)?;
    let inspect = inspect("xlsx", &out, &json!({}))?;
    assert_eq!(inspect["rows"][2]["cells"][1], "12");
    assert!(part(&out, "xl/charts/chart1.xml")?.contains("'Sheet1'!$B$2:$B$3"));
    let (another, _) = apply("xlsx", &out, &ops[6..])?;
    assert_eq!(
        Workbook::open(&another)?
            .charts(betteroffice_xlsx::SheetId(0))?
            .len(),
        2
    );
    let drawing = part(&another, "xl/drawings/drawing1.xml")?;
    let tree = roxmltree::Document::parse(&drawing)?;
    let starts: Vec<_> = tree
        .descendants()
        .filter(|n| n.has_tag_name("from"))
        .map(|a| a.children().find(|n| n.has_tag_name("row")).unwrap().text())
        .collect();
    assert_eq!(starts, vec![Some("0"), Some("17")]);
    let (saved, _) = apply(
        "xlsx",
        &another,
        &[Change::SetCell {
            sheet: None,
            cell: "B2".into(),
            value: "7".into(),
        }],
    )?;
    assert_eq!(
        Workbook::open(&saved)?
            .charts(betteroffice_xlsx::SheetId(0))?
            .len(),
        2
    );
    assert_eq!(
        super::inspect("xlsx", &saved, &json!({}))?["rows"][2]["cells"][1],
        "28"
    );
    let with_pivot = rewrite(
        Some(&saved),
        BTreeMap::from([(
            "xl/pivotTables/pivotTable1.xml".to_owned(),
            "<pivotTableDefinition/>".to_owned(),
        )]),
    )?;
    assert!(package::guard("xlsx", &with_pivot, &saved).is_err());
    Ok(())
}

#[test]
fn old_mac_line_breaks_and_bom_are_preserved() -> Result<()> {
    let file = b"\xef\xbb\xbfFirst\r\rThird\rLast\r";
    assert_eq!(inspect("txt", file, &json!({}))?["total"], 4);
    let (edited, preview) = apply(
        "txt",
        file,
        &[Change::ReplaceText {
            find: "Third\nLast".into(),
            value: "New\nLast".into(),
        }],
    )?;
    assert_eq!(preview[0]["at"], "Line 3");
    assert_eq!(edited, b"\xef\xbb\xbfFirst\r\rNew\rLast\r");
    assert_eq!(lines("one\r\ntwo\r\n").collect::<Vec<_>>(), ["one", "two"]);
    Ok(())
}

#[test]
fn reject_macro_packages_and_damaged_office_input() -> Result<()> {
    let x = blank("xlsx")?;
    let macro_file = rewrite(
        Some(&x),
        BTreeMap::from([(
            "xl/vbaProject.bin".to_string(),
            "<placeholder/>".to_string(),
        )]),
    )?;
    assert!(
        preflight("xlsx", &macro_file)
            .unwrap_err()
            .to_string()
            .contains("Macro")
    );
    assert!(preflight("docx", &x).is_err());
    assert!(preflight("xlsx", &x[..x.len() / 2]).is_err());
    assert!(preflight("txt", &[0, 1, 2, 3]).is_err());
    Ok(())
}

#[test]
fn append_respects_text_line_endings_and_word_body_boundaries() -> Result<()> {
    let append = |value: &str| Change::AppendText {
        value: value.to_owned(),
    };
    let (text, _) = apply(
        "txt",
        b"\xef\xbb\xbfFirst\r\n",
        &[append("Second\nThird\n")],
    )?;
    assert_eq!(text, b"\xef\xbb\xbfFirst\r\nSecond\r\nThird\r\n");
    let source = blank("docx")?;
    let main = "word/document.xml";
    let table = "<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w=\"2500\"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Final cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>";
    let body = part(&source, main)?.replace("<w:p/>", table);
    let original = rewrite(Some(&source), BTreeMap::from([(main.to_owned(), body)]))?;
    let (after, preview) = apply(
        "docx",
        &original,
        &[
            append("Conclusion"),
            append("R&D <notes>\n\tFurther reading"),
        ],
    )?;
    assert_eq!(preview.len(), 2);
    let xml = part(&after, main)?;
    assert!(xml.contains(table), "Existing table XML changed");
    let tree = roxmltree::Document::parse(&xml)?;
    let children: Vec<_> = tree
        .descendants()
        .find(|n| n.has_tag_name("body"))
        .unwrap()
        .children()
        .filter(|n| n.is_element())
        .map(|n| n.tag_name().name())
        .collect();
    assert_eq!(children, ["tbl", "p", "p", "p", "sectPr"]);
    let report = inspect("docx", &after, &json!({}))?;
    assert_eq!(report["sections"][0]["text"], "Final cell");
    assert_eq!(report["sections"][1]["text"], "Conclusion");
    assert_eq!(report["sections"][2]["text"], "R&D <notes>");
    assert!(xml.contains("<w:tab/>"));
    Ok(())
}
