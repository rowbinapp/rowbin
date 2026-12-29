//! Package operations keep every unrelated ZIP member in its original compressed form.
use anyhow::{Context, Result, bail, ensure};
use std::{
    collections::{BTreeMap, HashSet},
    io::{Cursor, Read, Write},
};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};
pub const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
pub const PKG: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
pub fn check(bytes: &[u8], main: &str) -> Result<()> {
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .context("Invalid or password-protected Office document")?;
    ensure!(zip.len() <= 10000, "Too many parts in this file");
    let mut size = 0u64;
    let mut seen = HashSet::new();
    for i in 0..zip.len() {
        let item = zip.by_index_raw(i)?;
        ensure!(
            !item
                .name()
                .to_ascii_lowercase()
                .ends_with("/vbaproject.bin"),
            "Macro-enabled Office files are unsupported"
        );
        size = size.saturating_add(item.size());
        ensure!(
            item.enclosed_name().is_some() && seen.insert(item.name().to_owned()),
            "Unsafe or duplicate package member"
        );
        ensure!(
            size <= 384 * 1024 * 1024,
            "Uncompressed Office file exceeds 384 MiB"
        );
    }
    ensure!(
        seen.contains(main) && seen.contains("[Content_Types].xml"),
        "Wrong Office format or damaged file"
    );
    Ok(())
}
pub fn part(bytes: &[u8], name: &str) -> Result<String> {
    let mut zip = ZipArchive::new(Cursor::new(bytes))?;
    let mut file = zip
        .by_name(name)
        .with_context(|| format!("Missing package member {name}"))?;
    ensure!(file.size() <= 64 * 1024 * 1024, "Part {name} is too large");
    let mut value = String::new();
    file.read_to_string(&mut value)?;
    Ok(value)
}
pub fn names(bytes: &[u8]) -> Result<HashSet<String>> {
    Ok(ZipArchive::new(Cursor::new(bytes))?
        .file_names()
        .map(str::to_owned)
        .collect())
}
pub fn rewrite(source: Option<&[u8]>, replacements: BTreeMap<String, String>) -> Result<Vec<u8>> {
    let mut target = ZipWriter::new(Cursor::new(Vec::new()));
    if let Some(source) = source {
        let mut old = ZipArchive::new(Cursor::new(source))?;
        for i in 0..old.len() {
            let file = old.by_index_raw(i)?;
            if !replacements.contains_key(file.name()) {
                target.raw_copy_file(file)?
            }
        }
    }
    for (name, xml) in replacements {
        roxmltree::Document::parse(&xml).with_context(|| format!("Invalid XML in {name}"))?;
        target.start_file(name, SimpleFileOptions::default())?;
        target.write_all(xml.as_bytes())?;
    }
    Ok(target.finish()?.into_inner())
}
pub fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
pub fn blank(ext: &str) -> Result<Vec<u8>> {
    let mut parts = BTreeMap::new();
    let (main, kind, more) = match ext {
        "docx" => {
            parts.insert("word/document.xml".into(),r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>"#.into());
            ("word/document.xml", "wordprocessingml.document", "")
        }
        "xlsx" => {
            let ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
            parts.insert("xl/workbook.xml".into(),format!(r#"<workbook xmlns="{ns}" xmlns:r="{REL}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#));
            parts.insert("xl/_rels/workbook.xml.rels".into(),format!(r#"<Relationships xmlns="{PKG}"><Relationship Id="rId1" Type="{REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#));
            parts.insert(
                "xl/worksheets/sheet1.xml".into(),
                format!(r#"<worksheet xmlns="{ns}" xmlns:r="{REL}"><sheetData/></worksheet>"#),
            );
            (
                "xl/workbook.xml",
                "spreadsheetml.sheet",
                r#"<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>"#,
            )
        }
        _ => bail!("Expected Office format"),
    };
    parts.insert("_rels/.rels".into(),format!(r#"<Relationships xmlns="{PKG}"><Relationship Id="rId1" Type="{REL}/officeDocument" Target="{main}"/></Relationships>"#));
    parts.insert("[Content_Types].xml".into(),format!(r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/{main}" ContentType="application/vnd.openxmlformats-officedocument.{kind}.main+xml"/>{more}</Types>"#));
    rewrite(None, parts)
}

/// Refuse a destructive round trip before letting it replace the actual file.
pub fn guard(ext: &str, source: &[u8], result: &[u8]) -> Result<()> {
    if !matches!(ext, "docx" | "xlsx") {
        return Ok(());
    }
    let protected = [
        "/pivotTables/",
        "/pivotCache/",
        "/charts/",
        "/media/",
        "/embeddings/",
        "/externalLinks/",
        "customXml/",
    ];
    let current = names(result)?;
    for part in names(source)? {
        if protected.iter().any(|p| part.contains(p)) && !current.contains(&part) {
            bail!("Saving would discard {part}. Save a copy instead.")
        }
    }
    Ok(())
}

/// Insert plain paragraphs as direct children of the final body section. The
/// last paragraph returned by an editor can be *inside* a table or a content
/// control, so it is not a safe anchor for an end-of-document insertion.
pub fn append_word(source: &[u8], text: &str) -> Result<Vec<u8>> {
    let main = "word/document.xml";
    let xml = part(source, main)?;
    let tree = roxmltree::Document::parse(&xml)?;
    let document = tree.root_element();
    let ns = document
        .tag_name()
        .namespace()
        .context("Missing Word namespace")?;
    let body = document
        .children()
        .find(|n| n.has_tag_name((ns, "body")))
        .context("Missing Word document body")?;
    let range = body.range();
    let mut insert = String::new();
    let namespace = escape(ns);
    for paragraph in text.split('\n') {
        insert.push_str(&format!(r#"<w:p xmlns:w="{namespace}"><w:r>"#));
        for (i, chunk) in paragraph.split('\t').enumerate() {
            if i > 0 {
                insert.push_str("<w:tab/>");
            }
            if !chunk.is_empty() {
                insert.push_str(r#"<w:t xml:space="preserve">"#);
                insert.push_str(&escape(chunk));
                insert.push_str("</w:t>");
            }
        }
        insert.push_str("</w:r></w:p>");
        ensure!(insert.len() <= 8 * 1024 * 1024, "Insert fewer paragraphs");
    }
    let mut result = xml.clone();
    if xml[..range.end].ends_with("/>") {
        let tag = xml[range.start + 1..range.end]
            .split([' ', '/', '\t', '\n', '\r'])
            .next()
            .context("Bad body element")?;
        result.replace_range(range.end - 2..range.end, &format!(">{insert}</{tag}>"));
    } else {
        let mut content = body
            .children()
            .filter(|n| n.is_element() && !n.has_tag_name((ns, "sectPr")));
        let first = content.next();
        // A newly created blank file has one empty placeholder paragraph.
        // Keep styled paragraphs, comments, images and other content intact.
        if let Some(p) = first
            && p.has_tag_name((ns, "p"))
            && content.next().is_none()
            && !p.has_children()
            && p.attributes().len() == 0
        {
            result.replace_range(p.range(), &insert);
        } else {
            let at = body
                .children()
                .find(|n| n.has_tag_name((ns, "sectPr")))
                .map(|n| n.range().start)
                .or_else(|| xml[..range.end].rfind("</"))
                .context("Invalid Word body")?;
            result.insert_str(at, &insert);
        }
    }
    rewrite(Some(source), BTreeMap::from([(main.to_owned(), result)]))
}
