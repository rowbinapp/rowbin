//! Insert native Excel charts without rebuilding the worksheet or its existing drawing.
use super::{
    package::{self, PKG, REL, escape, part},
    table,
};
use anyhow::{Context, Result, bail, ensure};
use betteroffice_xlsx::{CalculationOptions, CellRef, Workbook};
use roxmltree::Document;
use std::collections::{BTreeMap, HashSet};

fn add(xml: &str, child: &str) -> Result<String> {
    let tree = Document::parse(xml)?;
    let root = tree.root_element();
    let end = root.range().end;
    let mut res = xml.to_owned();
    if xml[..end].ends_with("/>") {
        let tag = xml[root.range().start + 1..end]
            .split([' ', '/', '\n', '\t', '\r'])
            .next()
            .unwrap();
        res.replace_range(end - 2..end, &format!(">{child}</{tag}>"));
    } else {
        res.insert_str(xml[..end].rfind("</").context("Invalid XML")?, child);
    }
    Ok(res)
}
fn rels(path: &str) -> String {
    let (folder, file) = path.rsplit_once('/').unwrap();
    format!("{folder}/_rels/{file}.rels")
}
fn resolve(base: &str, relationships: &str, id: &str) -> Result<String> {
    let tree = Document::parse(relationships)?;
    let target = tree
        .root_element()
        .children()
        .find(|n| n.attribute("Id") == Some(id) && n.attribute("TargetMode") != Some("External"))
        .and_then(|n| n.attribute("Target"))
        .context("Missing internal relationship")?;
    let mut parent = if target.starts_with('/') {
        Vec::new()
    } else {
        base.split('/').collect::<Vec<_>>()
    };
    parent.pop();
    for item in target.split('/') {
        match item {
            "" | "." => {}
            ".." => {
                parent.pop().context("Invalid package path")?;
            }
            name => parent.push(name),
        }
    }
    ensure!(parent.first() == Some(&"xl"), "Part is outside workbook");
    Ok(parent.join("/"))
}
fn next_part(names: &HashSet<String>, kind: &str) -> String {
    (1..)
        .map(|i| format!("xl/{kind}s/{kind}{i}.xml"))
        .find(|p| !names.contains(p))
        .unwrap()
}
fn relation(
    data: &[u8],
    names: &HashSet<String>,
    base: &str,
    target: &str,
    kind: &str,
    parts: &mut BTreeMap<String, String>,
) -> Result<String> {
    let path = rels(base);
    let old = if names.contains(&path) {
        part(data, &path)?
    } else {
        format!(r#"<Relationships xmlns="{PKG}"/>"#)
    };
    let tree = Document::parse(&old)?;
    let used: HashSet<_> = tree
        .descendants()
        .filter_map(|x| x.attribute("Id"))
        .collect();
    let id = (1..)
        .map(|i| format!("rId{i}"))
        .find(|s| !used.contains(s.as_str()))
        .unwrap();
    parts.insert(
        path,
        add(
            &old,
            &format!(
                r#"<Relationship xmlns="{PKG}" Id="{id}" Type="{REL}/{kind}" Target="/{target}"/>"#
            ),
        )?,
    );
    Ok(id)
}

// Account for other charts and images anchored to this part of the grid.
// A one-cell anchor has a physical size in EMUs, so reserve a chart-sized
// rectangle for it if there is no explicit second corner.
fn free_row(drawing: &Document<'_>, col: u32, mut row: u32) -> Result<u32> {
    let mut occupied = Vec::new();
    for shape in drawing.root_element().children().filter(|n| n.is_element()) {
        let point = |tag: &str| -> Option<(u32, u32)> {
            let corner = shape.children().find(|n| n.has_tag_name(tag))?;
            let coordinate = |name: &str| {
                corner
                    .children()
                    .find(|n| n.has_tag_name(name))?
                    .text()?
                    .parse::<u32>()
                    .ok()
            };
            Some((coordinate("col")?, coordinate("row")?))
        };
        let Some((left, top)) = point("from") else {
            continue;
        };
        let (right, bottom) =
            point("to").unwrap_or((left.saturating_add(8), top.saturating_add(16)));
        if left < col + 8 && right >= col {
            occupied.push((top, bottom));
        }
    }
    occupied.sort_unstable();
    for (top, bottom) in occupied {
        if top < row.saturating_add(16) && bottom >= row {
            row = bottom.saturating_add(1);
        }
    }
    ensure!(
        row <= 1_048_559,
        "No room for another chart below the existing drawings"
    );
    Ok(row)
}

pub fn insert(data: &[u8], sheet: &str, address: &str, title: &str, kind: &str) -> Result<Vec<u8>> {
    let r = table::range(address)?;
    ensure!(
        r.end.col > r.start.col && r.end.row > r.start.row,
        "Select headers and at least two columns"
    );
    ensure!(
        r.end.col - r.start.col <= 16 && r.end.row - r.start.row <= 10000,
        "Charts support up to 16 series and 10,000 rows"
    );
    ensure!(title.chars().count() <= 256, "Use a shorter title");
    let workbook = Workbook::open_recalculated(data, CalculationOptions::default())?;
    let tab = workbook.sheet(table::sheet_id(&workbook, Some(sheet))?)?;
    let book = part(data, "xl/workbook.xml")?;
    let tree = Document::parse(&book)?;
    let rid = tree
        .descendants()
        .find(|n| n.has_tag_name("sheet") && n.attribute("name") == Some(sheet))
        .and_then(|n| n.attribute((REL, "id")))
        .context("Cannot locate worksheet")?;
    let path = resolve(
        "xl/workbook.xml",
        &part(data, "xl/_rels/workbook.xml.rels")?,
        rid,
    )?;
    let xml = part(data, &path)?;
    let doc = Document::parse(&xml)?;
    ensure!(
        !doc.descendants().any(|n| n.has_tag_name("sheetProtection")),
        "Worksheet is protected"
    );
    let mut changed = BTreeMap::new();
    let names = package::names(data)?;
    let mut types = part(data, "[Content_Types].xml")?;
    let chart = next_part(&names, "chart");
    let (drawing, source) = if let Some(node) =
        doc.descendants().find(|n| n.has_tag_name("drawing"))
    {
        let id = node
            .attribute((REL, "id"))
            .context("Unsupported drawing relationship")?;
        let file = resolve(&path, &part(data, &rels(&path))?, id)?;
        let src = part(data, &file)?;
        (file, src)
    } else {
        let file = next_part(&names, "drawing");
        let id = relation(data, &names, &path, &file, "drawing", &mut changed)?;
        let ns = doc
            .root_element()
            .tag_name()
            .namespace()
            .context("Missing worksheet namespace")?;
        let element = format!(r#"<drawing xmlns="{ns}" xmlns:r="{REL}" r:id="{id}"/>"#);
        let mut edited = xml.clone();
        if let Some(after) = doc.root_element().children().find(|n| {
            matches!(
                n.tag_name().name(),
                "legacyDrawing"
                    | "legacyDrawingHF"
                    | "picture"
                    | "oleObjects"
                    | "controls"
                    | "webPublishItems"
                    | "tableParts"
                    | "extLst"
            )
        }) {
            edited.insert_str(after.range().start, &element);
        } else {
            edited = add(&xml, &element)?;
        }
        changed.insert(path, edited);
        types = add(
            &types,
            &format!(
                r#"<Override PartName="/{file}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>"#
            ),
        )?;
        (
            file,
            String::from(
                r#"<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>"#,
            ),
        )
    };
    let rel = relation(data, &names, &drawing, &chart, "chart", &mut changed)?;
    let drawings = Document::parse(&source)?;
    let frame_id = drawings
        .descendants()
        .filter_map(|n| n.attribute("id")?.parse::<u32>().ok())
        .max()
        .unwrap_or(0)
        .checked_add(1)
        .context("Drawing ID overflow")?;
    // An anchor across a frozen pane can be clipped to its top-left
    // quadrant. Place new charts in the scrollable part of the sheet.
    let frozen = tab.freeze_pane.as_ref();
    let col = (r.end.col + 2).max(frozen.map_or(0, |f| f.cols)).min(16374);
    let row = r.start.row.max(frozen.map_or(0, |f| f.rows)).min(1048555);
    let row = free_row(&drawings, col, row)?;
    let anchor = format!(
        r#"<xdr:twoCellAnchor xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:from><xdr:col>{col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>{row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>{}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>{}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="{frame_id}" name="Chart {frame_id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="{REL}" r:id="{rel}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>"#,
        col + 8,
        row + 16
    );
    changed.insert(drawing, add(&source, &anchor)?);
    types = add(
        &types,
        &format!(
            r#"<Override PartName="/{chart}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>"#
        ),
    )?;
    changed.insert("[Content_Types].xml".into(), types);
    let (tag, opts) = match kind {
        "bar" => (
            "barChart",
            r#"<c:barDir val="bar"/><c:grouping val="clustered"/>"#,
        ),
        "column" => (
            "barChart",
            r#"<c:barDir val="col"/><c:grouping val="clustered"/>"#,
        ),
        "line" => ("lineChart", r#"<c:grouping val="standard"/>"#),
        "pie" => ("pieChart", r#"<c:varyColors val="1"/>"#),
        _ => bail!("Choose column, bar, line or pie"),
    };
    let label = escape(title);
    let name = escape(&sheet.replace('\'', "''"));
    let at = |row, col| {
        let mut a = CellRef::new(row, col);
        a.abs_row = true;
        a.abs_col = true;
        a.to_a1()
    };
    let reference = |c| format!("'{name}'!{}:{}", at(r.start.row + 1, c), at(r.end.row, c));
    let value = |row, col| {
        tab.cell(CellRef::new(row, col))
            .map(|c| table::display(&c.value))
            .unwrap_or_default()
    };
    let points = |col, numeric| -> Result<String> {
        let mut rows = String::new();
        for (i, row) in ((r.start.row + 1)..=r.end.row).enumerate() {
            let val = value(row, col);
            if numeric && val.trim().is_empty() {
                continue;
            }
            if numeric {
                ensure!(
                    val.parse::<f64>().is_ok_and(f64::is_finite),
                    "Expected a number in {}",
                    at(row, col)
                )
            }
            rows.push_str(&format!(
                r#"<c:pt idx="{i}"><c:v>{}</c:v></c:pt>"#,
                escape(&val)
            ));
        }
        ensure!(
            !numeric || !rows.is_empty(),
            "The selected series has no values"
        );
        Ok(format!(
            r#"<c:ptCount val="{}"/>{rows}"#,
            r.end.row - r.start.row
        ))
    };
    let categories = points(r.start.col, false)?;
    let mut series = String::new();
    for (i, col) in (r.start.col + 1..=r.end.col).enumerate() {
        if i > 0 && kind == "pie" {
            bail!("Pie charts need one value column")
        }
        let heading = escape(&value(r.start.row, col));
        series.push_str(&format!(r#"<c:ser><c:idx val="{i}"/><c:order val="{i}"/><c:tx><c:strRef><c:f>'{name}'!{}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>{heading}</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>{}</c:f><c:strCache>{categories}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>{}</c:f><c:numCache><c:formatCode>General</c:formatCode>{}</c:numCache></c:numRef></c:val></c:ser>"#,at(r.start.row,col),reference(r.start.col),reference(col),points(col,true)?));
    }
    let (axis_ids, axes) = if kind == "pie" {
        ("", String::new())
    } else {
        let (categories, values) = if kind == "bar" {
            ("l", "b")
        } else {
            ("b", "l")
        };
        (
            r#"<c:axId val="101"/><c:axId val="102"/>"#,
            format!(
                r#"<c:catAx><c:axId val="101"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="{categories}"/><c:crossAx val="102"/></c:catAx><c:valAx><c:axId val="102"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="{values}"/><c:majorGridlines/><c:crossAx val="101"/></c:valAx>"#
            ),
        )
    };
    changed.insert(chart,format!(r#"<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{label}</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:layout/><c:{tag}>{opts}{series}{axis_ids}</c:{tag}>{axes}</c:plotArea><c:legend><c:legendPos val="b"/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>"#));
    package::rewrite(Some(data), changed)
}
