//! Isolate PDFium and Tesseract from the long-lived workspace. The broker opens
//! the source and passes a read-only descriptor, never an untrusted path.
use super::{Book, Page, Word, ocr};
use anyhow::{Context, Result, bail, ensure};
use pdfium_render::prelude::*;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek, Write},
    path::PathBuf,
    process::Command,
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

static POOL: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());
struct Permit;
impl Permit {
    fn take(stop: &CancellationToken) -> Result<Self> {
        let mut count = POOL.0.lock().unwrap();
        while *count >= 3 {
            ensure!(!stop.is_cancelled(), "Cancelled");
            count = POOL
                .1
                .wait_timeout(count, Duration::from_millis(75))
                .unwrap()
                .0;
        }
        *count += 1;
        Ok(Self)
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        *POOL.0.lock().unwrap() -= 1;
        POOL.1.notify_one();
    }
}

pub(super) fn run_into(
    file: File,
    request: Value,
    stop: &CancellationToken,
    out: &File,
) -> Result<()> {
    let _permit = Permit::take(stop)?;
    ensure!(!stop.is_cancelled(), "Cancelled");
    let mut error = tempfile::tempfile()?;
    let mut command = Command::new(std::env::current_exe()?);
    command.env_clear();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0).env("PATH", "/usr/bin:/bin");
    }
    #[cfg(windows)]
    for key in ["SystemRoot", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .env("LANG", "en_US.UTF-8")
        .arg("pdf-worker")
        .arg(request.to_string())
        .stdin(file)
        .stdout(out.try_clone()?)
        .stderr(error.try_clone()?)
        .spawn()
        .context("Could not launch the PDF worker")?;
    #[cfg(windows)]
    let group = crate::windows::job(child.id()).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                error.rewind()?;
                let mut report = String::new();
                error.take(2048).read_to_string(&mut report)?;
                if let Some(reason) = report.trim().strip_prefix("Export error: ") {
                    bail!("{reason}")
                }
                bail!("The PDF worker stopped. The file may be damaged or too complex.")
            }
            break;
        }
        if stop.is_cancelled() || started.elapsed() > Duration::from_secs(90) {
            // This child is the process group leader. Include its OCR subprocess.
            #[cfg(windows)]
            drop(group);
            #[cfg(unix)]
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.wait();
            bail!(if stop.is_cancelled() {
                "Cancelled"
            } else {
                "PDF page processing timed out"
            })
        }
        std::thread::sleep(Duration::from_millis(12));
    }
    Ok(())
}
pub(super) fn invoke(file: File, request: Value, stop: &CancellationToken) -> Result<Value> {
    let mut out = tempfile::tempfile()?;
    run_into(file, request, stop, &out)?;
    ensure!(
        out.metadata()?.len() <= 64 * 1024 * 1024,
        "PDF page too complex"
    );
    out.rewind()?;
    let mut bytes = vec![];
    out.read_to_end(&mut bytes)?;
    let mut response: Value =
        serde_json::from_slice(&bytes).context("Invalid PDF worker response")?;
    if let Some(msg) = response["error"].as_str() {
        bail!("{msg}")
    }
    Ok(response["result"].take())
}
pub(super) fn input_file() -> Result<File> {
    #[cfg(unix)]
    {
        use std::os::fd::AsFd;
        Ok(File::from(std::io::stdin().as_fd().try_clone_to_owned()?))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        Ok(File::from(
            std::io::stdin().as_handle().try_clone_to_owned()?,
        ))
    }
}
#[cfg(target_os = "macos")]
const PDFIUM: &str = "Frameworks/libpdfium.dylib";
#[cfg(target_os = "linux")]
const PDFIUM: &str = "Frameworks/libpdfium.so";
#[cfg(windows)]
const PDFIUM: &str = "Frameworks/pdfium.dll";
#[cfg(not(target_os = "macos"))]
pub(super) fn assets() -> Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().context("Missing executable directory")?;
    let mut paths = vec![dir.join("pdf-runtime")];
    if let Some(parent) = dir.parent() {
        paths.push(parent.join("lib/Rowbin/pdf-runtime"));
        paths.push(parent.join("lib/rowbin-desktop/pdf-runtime"));
        if parent.ends_with("target") {
            paths.push(parent.join("pdf-runtime"));
        }
    }
    paths
        .into_iter()
        .find(|p| p.join(PDFIUM).is_file())
        .context("Bundled PDF runtime missing")
}
#[cfg(target_os = "macos")]
pub(super) fn assets() -> Result<PathBuf> {
    assets_for(&std::env::current_exe()?)
}

#[cfg(target_os = "macos")]
fn assets_for(exe: &std::path::Path) -> Result<PathBuf> {
    // macOS may report the installer's /usr/local/bin/rowbin symlink.
    // Resolve it before locating the frameworks in Rowbin.app.
    let exe = exe.canonicalize()?;
    let dir = exe.parent().context("Missing application directory")?;
    let mut candidates = vec![dir.join("Rowbin.app/Contents")];
    if let Some(parent) = dir.parent() {
        if dir.ends_with("MacOS") {
            candidates.insert(0, parent.to_owned());
        }
        if parent.ends_with("target") {
            candidates.push(parent.join("pdf-runtime"))
        }
        if dir.ends_with("deps")
            && let Some(target) = parent.parent()
        {
            candidates.push(target.join("pdf-runtime"))
        }
    }
    candidates.into_iter().find(|p|p.join("Frameworks/libpdfium.dylib").is_file()).context("PDF runtime missing. Keep rowbin next to Rowbin.app or run bun run desktop:runtime for development.")
}
pub fn main(request: &str) -> Result<()> {
    let params: Value = serde_json::from_str(request)?;
    if params["action"] == "compose" {
        return super::export::compose(&params).inspect_err(|e| eprintln!("Export error: {e:#}"));
    }
    let response = match run(request) {
        Ok(v) => json!({"result":v}),
        Err(e) => json!({"error":format!("{e:#}")}),
    };
    std::io::stdout().write_all(&serde_json::to_vec(&response)?)?;
    Ok(())
}
fn run(request: &str) -> Result<Value> {
    let p: Value = serde_json::from_str(request)?;
    let source = input_file()?;
    ensure!(
        source.metadata()?.is_file() && source.metadata()?.len() <= super::MAX_PDF,
        "Invalid PDF input"
    );
    let root = assets()?;
    let pdfium = Pdfium::new(
        Pdfium::bind_to_library(root.join(PDFIUM)).context("Unable to load bundled PDFium")?,
    );
    let doc = pdfium
        .load_pdf_from_reader(source, None)
        .map_err(|err| match err {
            PdfiumError::PdfiumLibraryInternalError(
                PdfiumInternalError::PasswordError | PdfiumInternalError::SecurityError,
            ) => anyhow::anyhow!("Encrypted PDFs are unsupported. Open a decrypted copy."),
            _ => anyhow::anyhow!("Cannot read this PDF. The file may be damaged or incomplete."),
        })?;
    ensure!(
        matches!(
            doc.permissions().security_handler_revision(),
            Ok(PdfSecurityHandlerRevision::Unprotected)
        ),
        "Encrypted PDFs are unsupported. Open a decrypted copy."
    );
    ensure!(
        (1..=20000).contains(&doc.pages().len()),
        "PDFs must have 1 to 20,000 pages"
    );
    if p["action"] == "meta" {
        let pages = doc
            .pages()
            .page_sizes()?
            .iter()
            .map(|rect| [rect.width().value, rect.height().value])
            .collect::<Vec<_>>();
        ensure!(
            pages
                .iter()
                .flatten()
                .all(|&v| (0.01..=1_000_000.).contains(&v)),
            "Invalid PDF page dimensions"
        );
        return Ok(json!(Book {
            pages,
            signed: !doc.signatures().is_empty()
        }));
    }
    let number = p["page"].as_u64().context("Missing page")?;
    ensure!(
        (1..=doc.pages().len() as u64).contains(&number),
        "Choose an existing page"
    );
    let page = doc.pages().get(number as i32 - 1)?;
    if p["action"] == "render" {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let cfg = render_config(
            &page,
            p["width"].as_u64().unwrap_or(1200).clamp(64, 4096) as f32,
        );
        let image = page.render_with_config(&cfg)?.as_image()?.into_rgb8();
        let mut bytes = std::io::Cursor::new(Vec::new());
        image.write_to(&mut bytes, image::ImageFormat::Png)?;
        return Ok(json!({"image":STANDARD.encode(bytes.get_ref())}));
    }
    ensure!(p["action"] == "text", "Invalid page operation");
    let tessdata_dir = match p["tessdataDir"].as_str() {
        Some(dir) => {
            let path = PathBuf::from(dir)
                .canonicalize()
                .context("Invalid tessdata directory")?;
            ensure!(path.is_dir(), "Invalid tessdata directory");
            Some(path)
        }
        None => None,
    };
    let data_dir = tessdata_dir
        .clone()
        .unwrap_or_else(|| root.join("Resources/tessdata"));
    let raw_langs = p["languages"].as_str().context("Missing OCR languages")?;
    let mut codes = Vec::new();
    for code in raw_langs.split(['+', ',']).map(str::trim) {
        ensure!(
            super::packs::valid_code(code),
            "Unsupported OCR language '{code}'"
        );
        ensure!(
            data_dir.join(format!("{code}.traineddata")).is_file(),
            "OCR language pack '{code}' is missing"
        );
        if !codes.contains(&code) {
            codes.push(code);
        }
    }
    ensure!(!codes.is_empty(), "Choose at least one OCR language");
    let languages = codes.join("+");
    Ok(json!(recognize(
        &page,
        &languages,
        tessdata_dir.as_deref(),
        p["force"] == true,
    )?))
}
fn render_config(page: &PdfPage, width: f32) -> PdfRenderConfig {
    let w = page.width().value;
    let h = page.height().value;
    let scale = (width / w)
        .min(5000. / w.max(h))
        .min((12_000_000. / (w * h)).sqrt());
    PdfRenderConfig::new()
        .set_target_width((w * scale).round().max(1.) as i32)
        .set_target_height((h * scale).round().max(1.) as i32)
}
// Represent the invertible PDFium device transformation in page fractions.
// This also covers inherited crop boxes and pages rotated in the source PDF.
fn transform(page: &PdfPage) -> Result<[f32; 6]> {
    let cfg = PdfRenderConfig::new()
        .set_target_width(10000)
        .set_target_height(10000);
    let (x, y) = page.pixels_to_points(0, 0, &cfg)?;
    let (r, s) = page.pixels_to_points(10000, 0, &cfg)?;
    let (t, u) = page.pixels_to_points(0, 10000, &cfg)?;
    let m = [
        r.value - x.value,
        s.value - y.value,
        t.value - x.value,
        u.value - y.value,
        x.value,
        y.value,
    ];
    ensure!(
        m.iter().all(|v| v.is_finite()) && (m[0] * m[3] - m[1] * m[2]).abs() > 0.000001,
        "Invalid page coordinates"
    );
    Ok(m)
}
fn bounds(rect: PdfRect, m: [f32; 6]) -> [f32; 4] {
    let [a, b, c, d, x, y] = m;
    let det = a * d - b * c;
    let device = |u: f32, v: f32| {
        (
            ((d * (u - x) - c * (v - y)) / det).clamp(0., 1.),
            ((a * (v - y) - b * (u - x)) / det).clamp(0., 1.),
        )
    };
    let (x0, y0) = device(rect.left().value, rect.bottom().value);
    let (x1, y1) = device(rect.right().value, rect.top().value);
    [x0.min(x1), y0.min(y1), (x1 - x0).abs(), (y1 - y0).abs()]
}
fn embedded(page: &PdfPage, map: [f32; 6]) -> Result<Vec<Word>> {
    let text = page.text()?;
    let chars = text.chars();
    ensure!(chars.len() <= 200000, "Excessive text on a single page");
    let mut words: Vec<Word> = Vec::new();
    let mut separate = true;
    let mut newline = false;
    let rotation = page.rotation()?.as_degrees();
    for glyph in chars.iter() {
        let Some(c) = glyph.unicode_char() else {
            continue;
        };
        if c.is_whitespace() || c.is_control() || c == '\u{fffd}' {
            separate = true;
            newline |= c == '\r' || c == '\n';
            continue;
        }
        let Ok(rect) = glyph.tight_bounds().or_else(|_| glyph.loose_bounds()) else {
            continue;
        };
        let [x, y, w, h] = bounds(rect, map);
        if w <= 0. || h <= 0. || ![x, y, w, h].iter().all(|f| f.is_finite()) {
            continue;
        }
        let angle = (rotation - glyph.angle_degrees().unwrap_or_default())
            .round()
            .rem_euclid(360.) as u16;
        if !separate
            && let Some(prev) = words.last_mut()
            && prev.angle == angle
        {
            prev.text.push(c);
            let x0 = prev.x.min(x);
            let y0 = prev.y.min(y);
            prev.w = (prev.x + prev.w).max(x + w) - x0;
            prev.h = (prev.y + prev.h).max(y + h) - y0;
            prev.x = x0;
            prev.y = y0;
        } else {
            words.push(Word {
                text: c.to_string(),
                x,
                y,
                w,
                h,
                angle,
                newline,
                confidence: None,
            });
        }
        separate = false;
        newline = false;
    }
    Ok(words)
}
fn is_unspaced_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3000..=0x303F // CJK Symbols and Punctuation
            | 0x3040..=0x309F // Hiragana
            | 0x30A0..=0x30FF // Katakana
            | 0x3400..=0x4DBF // CJK Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0xFF00..=0xFFEF // Halfwidth and Fullwidth Forms
    )
}
fn join_words(words: &[Word]) -> String {
    let mut text = String::new();
    for word in words {
        if !text.is_empty() {
            if word.newline {
                text.push('\n');
            } else {
                let prev_cjk = text.chars().next_back().is_some_and(is_unspaced_cjk);
                let next_cjk = word.text.chars().next().is_some_and(is_unspaced_cjk);
                if !(prev_cjk && next_cjk) {
                    text.push(' ');
                }
            }
        }
        text.push_str(&word.text);
    }
    text
}
fn recognize(
    page: &PdfPage,
    languages: &str,
    tessdata_dir: Option<&std::path::Path>,
    force: bool,
) -> Result<Page> {
    let map = transform(page)?;
    let mut words = embedded(page, map)?;
    let original = words.len();
    let has_images = page.objects().iter().any(|o| {
        (o.as_image_object().is_some() || o.as_x_object_form_object().is_some())
            && o.bounds().is_ok_and(|q| {
                let [_, _, w, h] = bounds(q.to_rect(), map);
                w * h >= 0.004
            })
    });
    let mut detected_script = None;
    if original == 0 || force || has_images {
        let cfg = render_config(page, (page.width().value * 240. / 72.).clamp(1100., 4400.));
        let mut image = page.render_with_config(&cfg)?.as_image()?.into_luma8();
        ocr::mask(&mut image, &words);
        let (more, script) = ocr::recognize(image, languages, tessdata_dir)?;
        detected_script = script;
        if !more.is_empty() {
            words.extend(more);
            if original > 0 {
                words.sort_by(|a, b| a.y.total_cmp(&b.y));
                ocr::reading_order(&mut words);
            }
        }
    }
    let method = match (original, words.len()) {
        (0, 0) => "blank",
        (0, _) => "ocr",
        (a, b) if a == b => "embedded",
        _ => "mixed",
    };
    let recognized = words.len() - original;
    let confidence = (recognized > 0)
        .then(|| words.iter().filter_map(|w| w.confidence).sum::<f32>() / recognized as f32);
    let text = join_words(&words);
    ensure!(
        text.len() <= 1024 * 1024 && words.len() <= 50000,
        "Page text exceeds safety limits"
    );
    Ok(Page {
        text,
        words,
        method: method.into(),
        confidence,
        detected_script,
        map,
    })
}

#[test]
fn join_words_suppresses_spaces_between_cjk_while_keeping_latin_and_hangul() {
    let w = |text: &str, newline: bool| Word {
        text: text.into(),
        x: 0.,
        y: 0.,
        w: 0.1,
        h: 0.05,
        angle: 0,
        newline,
        confidence: Some(90.),
    };
    let joined = join_words(&[
        w("Invoice", false),
        w("請", false),
        w("求", false),
        w("書", false),
        w("2026", false),
        w("한국어", true),
        w("문서", false),
    ]);
    assert_eq!(joined, "Invoice 請求書 2026\n한국어 문서");
}

#[cfg(target_os = "macos")]
#[test]
fn installed_cli_finds_pdf_runtime_through_symlink() -> Result<()> {
    use std::{fs, os::unix::fs::symlink};
    let root = tempfile::tempdir()?;
    let contents = root.path().join("Applications/Rowbin.app/Contents");
    let bin = root.path().join("usr/local/bin");
    fs::create_dir_all(&bin)?;
    fs::create_dir_all(contents.join("MacOS"))?;
    fs::create_dir_all(contents.join("Frameworks"))?;
    let cli = contents.join("MacOS/rowbin");
    fs::write(&cli, [])?;
    fs::write(contents.join("Frameworks/libpdfium.dylib"), [])?;
    symlink(cli, bin.join("rowbin"))?;
    assert_eq!(assets_for(&bin.join("rowbin"))?, contents.canonicalize()?);
    Ok(())
}
