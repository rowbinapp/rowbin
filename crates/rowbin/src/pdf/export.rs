//! Add an invisible Unicode text layer without rasterizing or rewriting
//! original pages. A separate child parses the PDF and writes an incremental
//! revision to a private staging file. The broker owns the final destination.
use super::{Document, Page, Word, worker};
use crate::{
    jobs::Job,
    store::{canonical, request_path, required, uid},
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use lopdf::{Dictionary, IncrementalDocument, Object, ObjectId, Stream, dictionary};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt::Write as _,
    fs::File,
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    os::fd::AsFd,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

fn font(doc: &mut lopdf::Document) -> Result<ObjectId> {
    let ttf = std::fs::read(worker::assets()?.join("Resources/tessdata/pdf.ttf"))?;
    let file = doc.add_object(Stream::new(dictionary! {"Length1"=>ttf.len() as i64}, ttf));
    let descriptor=doc.add_object(dictionary!{
        "Type"=>"FontDescriptor","FontName"=>"GlyphLessFont","Flags"=>5,
        "FontBBox"=>vec![0.into(),0.into(),500.into(),1000.into()],
        "ItalicAngle"=>0,"Ascent"=>1000,"Descent"=>-1,"CapHeight"=>1000,"StemV"=>80,"FontFile2"=>file
    });
    let mut mapping = Stream::new(Dictionary::new(), [0, 1].repeat(65536));
    mapping.compress()?;
    let glyphs = doc.add_object(mapping);
    let info = dictionary! {"Registry"=>Object::string_literal("Adobe"),"Ordering"=>Object::string_literal("Identity"),"Supplement"=>0};
    let cid = doc.add_object(dictionary! {
        "Type"=>"Font","BaseFont"=>"GlyphLessFont","Subtype"=>"CIDFontType2",
        "CIDSystemInfo"=>info,"FontDescriptor"=>descriptor,"DW"=>500,"CIDToGIDMap"=>glyphs
    });
    // Each source code is a UTF-16BE code unit. Split ranges at byte boundaries.
    let mut cmap = String::from(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    for start in (0..256).step_by(64) {
        cmap.push_str("64 beginbfrange\n");
        for i in start..start + 64 {
            writeln!(cmap, "<{i:02X}00> <{i:02X}FF> <{i:02X}00>")?;
        }
        cmap.push_str("endbfrange\n");
    }
    cmap.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    let mut stream = Stream::new(Dictionary::new(), cmap.into_bytes());
    stream.compress()?;
    let unicode = doc.add_object(stream);
    Ok(doc.add_object(
        dictionary! {"Type"=>"Font","Subtype"=>"Type0","BaseFont"=>"GlyphLessFont",
        "Encoding"=>"Identity-H","DescendantFonts"=>vec![cid.into()],"ToUnicode"=>unicode},
    ))
}
fn word_matrix(word: &Word, map: [f32; 6]) -> [f32; 6] {
    let Word { x, y, w, h, .. } = *word;
    let [a, b, c, d, e, f] = map;
    // Baseline origin, advance and ascender vectors in normalized device space.
    let (x, y, dx, dy, hx, hy) = match word.angle {
        90 => (x, y, 0., h, w, 0.),
        180 => (x + w, y, -w, 0., 0., h),
        270 => (x + w, y + h, 0., -h, -w, 0.),
        _ => (x, y + h, w, 0., 0., -h),
    };
    let scale = 2. / word.text.encode_utf16().count().max(1) as f32;
    [
        (a * dx + c * dy) * scale,
        (b * dx + d * dy) * scale,
        a * hx + c * hy,
        b * hx + d * hy,
        a * x + c * y + e,
        b * x + d * y + f,
    ]
}
fn text_layer(page: &Page, name: &str) -> Result<String> {
    let mut buf = format!("q\nBT\n/{name} 1 Tf\n3 Tr\n");
    for word in page.words.iter().filter(|w| w.confidence.is_some()) {
        for n in word_matrix(word, page.map) {
            write!(&mut buf, "{n:.6} ")?;
        }
        buf.push_str("Tm <");
        for unit in word.text.encode_utf16() {
            write!(&mut buf, "{unit:04X}")?;
        }
        buf.push_str("> Tj\n");
    }
    buf.push_str("ET\nQ\n");
    Ok(buf)
}
fn attach(
    doc: &mut IncrementalDocument,
    page: ObjectId,
    content: Vec<u8>,
    font: ObjectId,
    name: &str,
) -> Result<()> {
    let old = doc.get_prev_documents();
    let (direct, ids) = old.get_page_resources(page)?;
    let mut resources = match (direct, ids.first()) {
        (Some(dict), _) => dict.clone(),
        (_, Some(id)) => old.get_dictionary(*id)?.clone(),
        _ => Dictionary::new(),
    };
    let mut fonts = if resources.has(b"Font") {
        resources.get_deref(b"Font", old)?.as_dict()?.clone()
    } else {
        Dictionary::new()
    };
    ensure!(!fonts.has(name.as_bytes()), "Font resource name collision");
    fonts.set(name, font);
    resources.set("Font", fonts);
    let mut new = old.get_dictionary(page)?.clone();
    let mut streams = if new.has(b"Contents") {
        match new.get_deref(b"Contents", old)? {
            Object::Array(a) => a.clone(),
            Object::Stream(_) => vec![new.get(b"Contents")?.clone()],
            Object::Null => vec![],
            _ => bail!("Invalid page content"),
        }
    } else {
        vec![]
    };
    // Isolate the original graphics state, including any coordinate changes.
    // Keep existing text (often a digital heading) ahead of the new scan layer.
    let begin = Stream::new(Dictionary::new(), b"q\n".to_vec());
    streams.insert(0, doc.new_document.add_object(begin).into());
    let mut layer = Stream::new(Dictionary::new(), [b"\nQ\n".as_slice(), &content].concat());
    layer.compress()?;
    streams.push(doc.new_document.add_object(layer).into());
    new.set("Resources", resources);
    new.set("Contents", streams);
    doc.new_document.set_object(page, new);
    Ok(())
}
pub(super) fn compose(p: &Value) -> Result<()> {
    let source = File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
    ensure!(source.metadata()?.len() <= super::MAX_PDF, "PDF too large");
    let mut doc =
        IncrementalDocument::load_from(source).context("Cannot add text layers to this PDF")?;
    ensure!(
        !doc.get_prev_documents().is_encrypted(),
        "Encrypted PDFs cannot be changed"
    );
    let pages = doc.get_prev_documents().get_pages();
    ensure!(
        pages.len() as u64 == p["count"].as_u64().unwrap_or(0),
        "Cannot resolve all PDF pages for export"
    );
    let font = font(&mut doc.new_document)?;
    let name = required(p, "font")?;
    let layers = BufReader::new(crate::store::open_regular(Path::new(required(
        p, "layers",
    )?))?);
    for line in layers.lines() {
        let (n, body): (u32, String) = serde_json::from_str(&line?)?;
        attach(
            &mut doc,
            *pages.get(&n).context("Missing PDF page")?,
            body.into_bytes(),
            font,
            name,
        )?;
    }
    let mut output = BufWriter::new(std::io::stdout().lock());
    doc.save_to(&mut output)?;
    output.flush()?;
    Ok(())
}

struct Transfer {
    path: PathBuf,
    origin: String,
    share: Value,
    revision: String,
    file: File,
    format: String,
    created: Instant,
}
const CHUNK: usize = 192 * 1024;
#[derive(Default, Clone)]
pub(crate) struct Exports(Arc<Mutex<HashMap<String, Transfer>>>);
impl Exports {
    fn keep(&self, job: &Job, doc: &Document, format: &str, file: File) -> Result<Value> {
        let id = uid();
        let mut active = self.0.lock().unwrap();
        if active.len() >= 6
            && let Some(old) = active
                .iter()
                .min_by_key(|(_, f)| f.created)
                .map(|(id, _)| id.clone())
        {
            active.remove(&old);
        }
        active.insert(
            id.clone(),
            Transfer {
                path: doc.path.clone(),
                share: job.request["share"].clone(),
                origin: required(&job.request, "origin")?.into(),
                revision: doc.revision().to_owned(),
                file,
                format: format.to_string(),
                created: Instant::now(),
            },
        );
        drop(active);
        self.chunk(&json!({"path":doc.path,"root":job.request["origin"],"share":job.request["share"],"exportId":id}))
    }
    pub(crate) fn chunk(&self, p: &Value) -> Result<Value> {
        let id = required(p, "exportId")?;
        let path = request_path(p)?;
        let mut active = self.0.lock().unwrap();
        active.retain(|_, f| f.created.elapsed() < Duration::from_secs(900));
        let item = active
            .get_mut(id)
            .filter(|f| f.path == path && p["root"] == f.origin && p["share"] == f.share)
            .context("Unknown or expired export. Start another export.")?;
        let size = item.file.metadata()?.len();
        let offset = p["offset"].as_u64().unwrap_or_default();
        ensure!(offset <= size, "Invalid export offset");
        item.file.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::with_capacity(CHUNK);
        (&mut item.file)
            .take(CHUNK as u64)
            .read_to_end(&mut bytes)?;
        let end = offset + bytes.len() as u64;
        Ok(
            json!({"format":item.format,"size":size,"revision":item.revision,"data":STANDARD.encode(bytes),
          "exportId":id,"offset":offset,"nextOffset":(end<size).then_some(end)}),
        )
    }
}
fn write(job: &Job, doc: &Document, format: &str, out: &mut File) -> Result<()> {
    let p = &job.request;
    if format == "pdf" {
        std::io::copy(&mut doc.file()?, out)?;
        return doc.check();
    }
    let searchable = format == "searchable-pdf";
    if searchable {
        ensure!(
            !doc.info.book.signed,
            "This PDF is signed. Export text or an unmodified copy to preserve the signature."
        );
    }
    let mut layers = NamedTempFile::new()?;
    let font = format!("RB{}", uid().replace('-', ""));
    let mut added = 0;
    let range = doc.range(p)?;
    let total = range.end() - range.start() + 1;
    for (i, n) in range.enumerate() {
        let page = doc.page(n, p, &job.cancel)?;
        if searchable {
            if matches!(page.method.as_str(), "ocr" | "mixed") {
                serde_json::to_writer(&mut layers, &(n, text_layer(&page, &font)?))?;
                writeln!(layers)?;
                added += 1;
            }
        } else {
            if format == "md" {
                writeln!(out, "## Page {n}\n\n{}\n", page.text)?;
            } else {
                if i > 0 {
                    writeln!(out, "\u{000c}")?
                }
                writeln!(out, "{}", page.text)?;
            }
            ensure!(
                out.stream_position()? <= crate::formats::MAX_FILE as u64,
                "Text export exceeds 64 MiB. Export a smaller range."
            );
        }
        job.event(json!({"type":"progress","unit":"page","page":n,"current":i+1,"total":total,"method":page.method}))?;
    }
    if searchable {
        if added == 0 {
            std::io::copy(&mut doc.file()?, out)?;
        } else {
            layers.flush()?;
            worker::run_into(
                doc.file()?,
                json!({"action":"compose","font":font,"layers":layers.path().canonicalize()?,"count":doc.len()}),
                &job.cancel,
                out,
            )?;
            ensure!(
                out.metadata()?.len() <= super::MAX_PDF,
                "Searchable copy exceeds 256 MiB. Export text instead."
            );
            out.rewind()?;
            let verify = worker::invoke(out.try_clone()?, json!({"action":"meta"}), &job.cancel)?;
            let book: super::Book = serde_json::from_value(verify)?;
            ensure!(
                book.pages == doc.info.book.pages,
                "Export validation failed. Original pages could not be preserved."
            );
        }
    }
    doc.check()
}
pub(super) fn run(job: &Job, doc: &Document) -> Result<Value> {
    let p = &job.request;
    let format = p["format"].as_str().unwrap_or("pdf");
    let ext = match format {
        "pdf" | "searchable-pdf" => "pdf",
        "txt" => "txt",
        "md" => "md",
        _ => bail!("Choose pdf, searchable-pdf, md or txt"),
    };
    if ext == "pdf" {
        ensure!(
            p["range"].is_null(),
            "PDF copies preserve every page. Use a page range with txt or md."
        )
    }
    if !p["origin"].is_null() {
        ensure!(p["to"].is_null(), "MCP cannot write exported files");
        let mut file = tempfile::tempfile()?;
        write(job, doc, format, &mut file)?;
        return job.runtime.exports.keep(job, doc, format, file);
    }
    let path = canonical(Path::new(required(p, "to")?))?;
    ensure!(
        crate::formats::kind(&path)? == ext,
        "Choose a .{ext} destination"
    );
    ensure!(
        !path.try_exists()? && !path.is_symlink(),
        "Choose a new filename. Existing files cannot be overwritten."
    );
    let dir = path.parent().context("Missing destination folder")?;
    let mut tmp = NamedTempFile::new_in(dir)?;
    write(job, doc, format, tmp.as_file_mut())?;
    tmp.as_file().sync_all()?;
    let size = tmp.as_file().metadata()?.len();
    ensure!(!job.cancel.is_cancelled(), "Cancelled");
    doc.check()?;
    let db = job.db().db()?;
    ensure!(
        !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM drafts WHERE path=?)",
            [path.to_string_lossy()],
            |row| row.get::<_, bool>(0)
        )?,
        "Unsaved changes at the destination. Choose a new filename."
    );
    tmp.persist_noclobber(&path)?;
    Ok(json!({"path":path,"size":size,"format":format}))
}
