//! File-backed PDFs. Page text, thumbnails and images are independent requests.
//! No PDF bytes go through the whole-document draft or editor transport.
mod ocr;
pub mod worker;
use crate::store::{Store, now, required};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::{Read, Seek},
    ops::RangeInclusive,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, LazyLock, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

pub const MAX_PDF: u64 = 256 * 1024 * 1024;
const VERSION: &str = "pdfium8230-tess556-fast8741641-2";
const PACKS: [&str; 8] = ["eng", "rus", "deu", "fra", "spa", "por", "ita", "ukr"];

#[derive(Serialize, Deserialize)]
struct Book {
    pages: Vec<[f32; 2]>,
    signed: bool,
}
#[derive(Serialize, Deserialize, Debug)]
pub struct Word {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub angle: u16,
    pub newline: bool,
    pub confidence: Option<f32>,
}
#[derive(Serialize, Deserialize)]
pub struct Page {
    pub words: Vec<Word>,
    pub text: String,
    pub method: String,
    pub confidence: Option<f32>,
    map: [f32; 6],
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stamp {
    device: u64,
    inode: u64,
    length: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl Stamp {
    #[cfg(windows)]
    fn read(file: &File) -> Result<Self> {
        let info = crate::windows::identity(file)?;
        Ok(Self {
            device: info.volume,
            inode: info.index,
            length: file.metadata()?.len(),
            modified: (info.write, 0),
            changed: (info.change, 0),
        })
    }
    #[cfg(unix)]
    fn read(file: &File) -> Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata()?;
        Ok(Self {
            device: m.dev(),
            inode: m.ino(),
            length: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }
}
struct MetadataEntry {
    stamp: Stamp,
    revision: String,
    book: Book,
}
static BOOKS: Mutex<VecDeque<Arc<MetadataEntry>>> = Mutex::new(VecDeque::new());

/// Concurrent viewers, SQL and assistant jobs share recognition work. Waiting
/// never holds the database lock or one of the PDF worker slots.
#[derive(Clone, PartialEq, Eq, Hash)]
struct PageKey {
    revision: String,
    engine: String,
    number: usize,
}
static LOADING: LazyLock<Mutex<HashMap<PageKey, bool>>> = LazyLock::new(Mutex::default);
static PAGE_READY: Condvar = Condvar::new();
struct Reading(PageKey);
impl Reading {
    fn begin(key: PageKey, stop: &CancellationToken) -> Result<Self> {
        let mut active = LOADING.lock().unwrap();
        while active.contains_key(&key) {
            ensure!(!stop.is_cancelled(), "Cancelled");
            active = PAGE_READY
                .wait_timeout(active, Duration::from_millis(75))
                .unwrap()
                .0;
        }
        ensure!(!stop.is_cancelled(), "Cancelled");
        active.insert(key.clone(), true);
        Ok(Self(key))
    }
    // Serialize the clear and the eventual write with the same Store lock.
    fn can_cache(&self) -> bool {
        LOADING.lock().unwrap().get(&self.0) == Some(&true)
    }
    fn invalidate(revision: &str) {
        for (key, keep) in LOADING.lock().unwrap().iter_mut() {
            if key.revision == revision {
                *keep = false;
            }
        }
    }
}
impl Drop for Reading {
    fn drop(&mut self) {
        LOADING.lock().unwrap().remove(&self.0);
        PAGE_READY.notify_all();
    }
}
#[derive(Clone)]
pub struct Document {
    store: Store,
    path: PathBuf,
    info: Arc<MetadataEntry>,
}
pub fn languages(p: &Value) -> Result<String> {
    let s = p["languages"].as_str().unwrap_or("eng,rus");
    let mut codes = Vec::new();
    for code in s.split([',', '+']).map(str::trim) {
        ensure!(
            PACKS.contains(&code),
            "Choose OCR languages from eng, rus, deu, fra, spa, por, ita, ukr"
        );
        if !codes.contains(&code) {
            codes.push(code)
        }
    }
    Ok(codes.join("+"))
}
fn open_file(path: &Path) -> Result<File> {
    let file = crate::store::open_regular(path)?;
    ensure!(
        file.metadata()?.len() <= MAX_PDF,
        "PDFs larger than 256 MiB are unsupported"
    );
    Ok(file)
}
impl Document {
    pub fn open(store: &Store, path: &Path) -> Result<Self> {
        let mut file = open_file(path)?;
        let stamp = Stamp::read(&file)?;
        let cached = BOOKS
            .lock()
            .unwrap()
            .iter()
            .find(|entry| entry.stamp == stamp)
            .cloned();
        let info = if let Some(entry) = cached {
            entry
        } else {
            let mut sha = Sha256::new();
            let n = std::io::copy(&mut (&mut file).take(MAX_PDF + 1), &mut sha)?;
            ensure!(n == stamp.length, "PDF changed while opening");
            let revision = format!("{:x}", sha.finalize());
            file.rewind()?;
            let book: Book = serde_json::from_value(worker::invoke(
                file,
                json!({"action":"meta"}),
                &CancellationToken::new(),
            )?)?;
            let entry = Arc::new(MetadataEntry {
                stamp,
                revision,
                book,
            });
            let mut books = BOOKS.lock().unwrap();
            if books.len() >= 32 {
                books.pop_front();
            }
            books.push_back(entry.clone());
            entry
        };
        let doc = Self {
            store: store.clone(),
            path: path.to_owned(),
            info,
        };
        doc.check()?;
        Ok(doc)
    }
    fn file(&self) -> Result<File> {
        let file = open_file(&self.path)?;
        ensure!(
            Stamp::read(&file)? == self.info.stamp,
            "Conflict: PDF changed. Reopen it."
        );
        Ok(file)
    }
    pub fn check(&self) -> Result<()> {
        self.file().map(drop)
    }
    pub fn revision(&self) -> &str {
        &self.info.revision
    }
    pub fn size(&self) -> u64 {
        self.info.stamp.length
    }
    pub fn len(&self) -> usize {
        self.info.book.pages.len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn describe(&self) -> Value {
        json!({"pages":self.info.book.pages,"signed":self.info.book.signed,"languages":PACKS})
    }
    pub fn range(&self, p: &Value) -> Result<RangeInclusive<usize>> {
        if let Some(selection) = p["selection"].as_str() {
            ensure!(!selection.is_empty(), "Choose a text selection");
            let first = p["range"]
                .as_str()
                .unwrap_or("1")
                .parse::<usize>()
                .context("Invalid PDF selection page")?;
            ensure!(
                (1..=self.len()).contains(&first),
                "Invalid PDF selection page"
            );
            return Ok(first..=first);
        }
        let Some(s) = p["range"].as_str() else {
            return Ok(1..=self.len());
        };
        let (a, b) = s.split_once(':').unwrap_or((s, s));
        let parse = |s: &str| {
            s.trim()
                .parse::<usize>()
                .context("Use a PDF page number or range such as 2:7")
        };
        let (a, b) = (parse(a)?, parse(b)?);
        ensure!(
            a >= 1 && a <= b && b <= self.len(),
            "Choose pages from 1 to {}",
            self.len()
        );
        Ok(a..=b)
    }
    fn index(&self, p: &Value) -> Result<usize> {
        let i = p["page"].as_u64().context("Specify a page number")? as usize;
        ensure!(
            (1..=self.len()).contains(&i),
            "Choose pages from 1 to {}",
            self.len()
        );
        Ok(i)
    }
    pub fn page(&self, n: usize, p: &Value, stop: &CancellationToken) -> Result<Page> {
        ensure!(!stop.is_cancelled(), "Cancelled");
        if let Some(excerpt) = p["selection"].as_str() {
            return Ok(Page {
                words: vec![],
                text: excerpt.into(),
                method: "excerpt".into(),
                confidence: None,
                map: [0.; 6],
            });
        }
        let lang = languages(p)?;
        let key = format!("{VERSION}/{lang}");
        let request = Reading::begin(
            PageKey {
                revision: self.revision().to_owned(),
                engine: key.clone(),
                number: n,
            },
            stop,
        )?;
        let file = self.file()?;
        let force = p["force"] == true;
        if !force {
            let cached: Option<Vec<u8>> = self
                .store
                .db()?
                .query_row(
                    "SELECT body FROM pdf_pages WHERE revision=? AND engine=? AND page=?",
                    params![self.revision(), key, n as i64],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(data) = cached
                && let Ok(page) = serde_json::from_slice(&data)
            {
                return Ok(page);
            }
        }
        let data = worker::invoke(
            file,
            json!({"action":"text","page":n,"languages":lang,"force":force}),
            stop,
        )
        .with_context(|| format!("Cannot read PDF page {n}"))?;
        self.check()?;
        let page = serde_json::from_value::<Page>(data)?;
        let bytes = serde_json::to_vec(&page)?;
        let conn = self.store.db()?;
        ensure!(!stop.is_cancelled(), "Cancelled");
        if !request.can_cache() {
            return Ok(page);
        }
        conn.execute("INSERT OR REPLACE INTO pdf_pages(revision,engine,page,body,updated) VALUES (?,?,?,?,?)",
            params![self.revision(),key,n as i64,bytes,now()])?;
        // Trim in batches rather than sorting every cached page for each insert.
        let size: i64 = conn.query_row("SELECT SUM(length(body)) FROM pdf_pages", [], |row| {
            row.get(0)
        })?;
        if size > 256 * 1024 * 1024 {
            conn.execute("DELETE FROM pdf_pages WHERE rowid IN (SELECT rowid FROM
                (SELECT rowid,sum(length(body)) OVER (ORDER BY updated DESC, rowid DESC) AS total FROM pdf_pages)
                WHERE total>?)", [224 * 1024 * 1024])?;
        }
        Ok(page)
    }
    pub fn ui(&self, op: &str, p: &Value, stop: &CancellationToken) -> Result<Value> {
        ensure!(
            required(p, "revision")? == self.revision(),
            "Conflict: PDF changed. Reopen it."
        );
        if op == "pdfClear" {
            let db = self.store.db()?;
            Reading::invalidate(self.revision());
            let cleared =
                db.execute("DELETE FROM pdf_pages WHERE revision=?", [self.revision()])?;
            return Ok(json!({"cleared":cleared}));
        }
        let n = self.index(p)?;
        match op {
            "pdfPage" => Ok(json!(self.page(n, p, stop)?)),
            "pdfRender" => {
                let result = worker::invoke(
                    self.file()?,
                    json!({"action":"render","page":n,"width":p["width"]}),
                    stop,
                )?;
                self.check()?;
                Ok(result)
            }
            _ => bail!("Unsupported PDF request"),
        }
    }
    pub fn inspect(&self, p: &Value, stop: &CancellationToken) -> Result<Value> {
        let range = self.range(p)?;
        let total = range.end() - range.start() + 1;
        let search = p["search"].as_str().unwrap_or_default().to_lowercase();
        let start = p["offset"].as_u64().unwrap_or_default() as usize;
        let count = p["limit"].as_u64().unwrap_or(80).clamp(1, 200) as usize;
        let mut matched = 0;
        let mut rows = vec![];
        for n in range {
            if search.is_empty() && (matched < start || rows.len() >= count) {
                matched += 1;
                continue;
            }
            let page = self.page(n, p, stop)?;
            if !search.is_empty() && !page.text.to_lowercase().contains(&search) {
                continue;
            }
            if matched >= start && rows.len() < count {
                rows.push(json!({"index":n,"text":page.text.chars().take(8000).collect::<String>(),
                    "method":page.method,"confidence":page.confidence,"truncated":page.text.chars().count()>8000}));
            }
            matched += 1;
        }
        self.check()?;
        Ok(json!({"unit":"page","total":total,"matched":matched,"offset":start,"sections":rows}))
    }
}

mod export;
pub(crate) use export::Exports;

pub fn has_pdf(p: &Value) -> bool {
    fn pdf(src: &Value) -> bool {
        src["path"].as_str().is_some_and(|s| {
            Path::new(s)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        })
    }
    pdf(p) || p["sources"].as_array().is_some_and(|a| a.iter().any(pdf))
}
fn bind(store: &Store, src: &mut Value) -> Result<()> {
    let snap = store.source(src)?;
    ensure!(
        src["revision"].is_null() || src["revision"] == snap.rev,
        "Conflict: a source changed. Reopen it."
    );
    if let Some(doc) = snap.pdf {
        doc.range(src)?;
        languages(src)?;
    }
    src["revision"] = json!(snap.rev);
    src["path"] = json!(snap.path);
    Ok(())
}
pub fn prepare(store: &Store, mut p: Value) -> Result<Value> {
    if p["mode"] == "pdfRead" && p["operation"] == "query" {
        let sources = p["sources"].as_array_mut().context("Choose sources")?;
        ensure!(
            (1..=12).contains(&sources.len()),
            "Choose one to twelve sources"
        );
        for source in &mut *sources {
            bind(store, source)?
        }
        p["path"] = sources[0]["path"].clone();
    } else {
        bind(store, &mut p)?;
        ensure!(
            crate::formats::kind(Path::new(required(&p, "path")?))? == "pdf",
            "Choose a PDF"
        );
    }
    if p["mode"] == "pdfExport" && !p["origin"].is_null() {
        ensure!(p["to"].is_null(), "MCP cannot write exported files");
    }
    p["name"] = json!(match p["mode"].as_str() {
        Some("pdfRead") if p["operation"] == "query" => "Query PDF pages",
        Some("pdfRead") => "Read PDF pages",
        Some("pdfExport") => "Export PDF",
        _ if p["search"].is_string() => "Find in PDF",
        _ => "Recognize text",
    });
    Ok(p)
}
pub fn run_job(job: &crate::jobs::Job) -> Result<Value> {
    let p = &job.request;
    if p["mode"] == "pdfRead" && p["operation"] == "query" {
        return crate::query::run_with(job.db(), p, &job.cancel);
    }
    let snapshot = job.db().source(p)?;
    ensure!(
        p["revision"] == snapshot.rev,
        "Conflict: PDF changed. Reopen it."
    );
    if p["mode"] == "pdfRead" {
        return snapshot.inspect_with(p, &job.cancel);
    }
    let doc = snapshot.pdf.context("Choose a PDF")?;
    if p["mode"] == "pdfExport" {
        return export::run(job, &doc);
    }
    let range = doc.range(p)?;
    let total = range.end() - range.start() + 1;
    let search = p["search"].as_str().unwrap_or_default().to_lowercase();
    let mut matches = vec![];
    let mut recognized = 0;
    let mut words = 0;
    let mut blank = 0;
    let mut options = p.clone();
    let mut completed = Vec::new();
    if p["force"] == true {
        let db = job.db().db()?;
        let mut q = db.prepare("SELECT row_no FROM checkpoints WHERE job=? ORDER BY row_no")?;
        completed = q
            .query_map([&job.id], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    }
    for (i, n) in range.enumerate() {
        options["force"] =
            json!(p["force"] == true && completed.binary_search(&(n as i64)).is_err());
        let page = doc.page(n, &options, &job.cancel)?;
        if p["force"] == true {
            job.db().db()?.execute(
                "INSERT OR REPLACE INTO checkpoints(job,row_no,output) VALUES(?,?,'{}')",
                params![job.id, n as i64],
            )?;
        }
        if matches!(page.method.as_str(), "ocr" | "mixed") {
            recognized += 1
        }
        if page.method == "blank" {
            blank += 1
        }
        words += page.words.len();
        let count = if search.is_empty() {
            0
        } else {
            page.text.to_lowercase().matches(&search).count()
        };
        if count > 0 {
            matches.push(json!({"page":n,"count":count}))
        }
        job.event(json!({"type":"progress","unit":"page","current":i+1,"total":total,"page":n,"method":page.method,"confidence":page.confidence,"matches":count}))?;
    }
    doc.check()?;
    Ok(
        json!({"pages":total,"recognized":recognized,"blank":blank,"words":words,"matches":matches,"languages":languages(p)?,"revision":doc.revision()}),
    )
}
impl crate::jobs::Runtime {
    pub(crate) async fn page(&self, op: &str, body: Value) -> Result<Value> {
        let id = required(&body, "ticket")?.to_string();
        let stop = CancellationToken::new();
        {
            let mut active = self.pages.lock().await;
            if op == "pdfStop" {
                if let Some(t) = active.get(&id) {
                    t.cancel();
                }
                return Ok(json!(true));
            }
            ensure!(!active.contains_key(&id), "Duplicate page request");
            active.insert(id.clone(), stop.clone());
        }
        let store = self.store.clone();
        let op = op.to_owned();
        let result = tokio::task::spawn_blocking(move || {
            store
                .source(&body)?
                .pdf
                .context("Choose a PDF")?
                .ui(&op, &body, &stop)
        })
        .await;
        self.pages.lock().await.remove(&id);
        result?
    }
    // Long PDF requests are persisted jobs. Small requests from an MCP caller
    // can return the usual result directly within the tool timeout.
    pub(crate) async fn pdf_read(&self, mut body: Value) -> Result<Value> {
        body["mode"] = json!("pdfRead");
        body["operation"] = body["op"].clone();
        body["origin"] = body["root"].clone();
        let root = body["origin"].clone();
        let share = body["share"].clone();
        let mut launch = self.start(body, None).await?;
        launch["pdfPending"] = json!(true);
        if root.is_string() {
            for _ in 0..40 {
                tokio::time::sleep(std::time::Duration::from_millis(75)).await;
                let mut result = self
                    .handle(
                        "job",
                        json!({"id":launch["id"],"origin":root,"share":share}),
                    )
                    .await?;
                match result["status"].as_str() {
                    Some("completed") => return Ok(result["result"].take()),
                    Some("failed" | "cancelled") => bail!(
                        "{}",
                        result["result"]["error"]
                            .as_str()
                            .unwrap_or("Read cancelled")
                    ),
                    _ => (),
                }
            }
        }
        Ok(launch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_prevents_an_inflight_result_from_filling_the_cache_again() {
        let make = |id: &str| PageKey {
            revision: id.into(),
            engine: "eng".into(),
            number: 1,
        };
        let stop = CancellationToken::new();
        let reading = Reading::begin(make("first"), &stop).unwrap();
        let other = Reading::begin(make("other"), &stop).unwrap();
        Reading::invalidate("first");
        assert!(!reading.can_cache());
        assert!(other.can_cache());
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(Reading::begin(make("first"), &cancelled).is_err());
        drop(reading);
        assert!(Reading::begin(make("first"), &stop).unwrap().can_cache());
    }
}
