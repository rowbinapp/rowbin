//! Offline OCR language pack catalog, SHA-256-verified installation, local import,
//! OS locale defaults, and lazy merged tessdata staging.
use super::worker::assets;
use crate::store::{Store, open_regular};
use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
    time::Duration,
};
use tempfile::NamedTempFile;

const CATALOG_JSON: &str = include_str!("tessdata_catalog.json");
const MAX_DOWNLOAD_BYTES: usize = 32 * 1024 * 1024;
const MAX_IMPORT_BYTES: usize = 64 * 1024 * 1024;
const MAX_ACTIVE_LANGUAGES: usize = 12;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackMeta {
    pub code: String,
    pub name: String,
    pub native_name: String,
    pub script: String,
    pub rtl: bool,
    pub cjk: bool,
    pub bundled: bool,
    pub bytes: u64,
    pub sha256: String,
    pub locales: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct Catalog {
    pub commit: String,
    pub packs: Vec<PackMeta>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct CustomPack {
    label: String,
    sha256: String,
    bytes: u64,
}

#[derive(Debug, Clone)]
pub struct ResolvedLanguages {
    pub codes: Vec<String>,
    pub tess_arg: String,
    pub comma: String,
    pub cache_tag: String,
    pub uses_user_packs: bool,
}

static CATALOG: OnceLock<Catalog> = OnceLock::new();
static SYSTEM_LOCALE: OnceLock<Option<String>> = OnceLock::new();

pub fn catalog() -> &'static Catalog {
    CATALOG.get_or_init(|| {
        serde_json::from_str(CATALOG_JSON).expect("Embedded tessdata catalog JSON must be valid")
    })
}

pub fn find_catalog(code: &str) -> Option<&'static PackMeta> {
    catalog().packs.iter().find(|p| p.code == code)
}

pub fn valid_code(code: &str) -> bool {
    if code == "osd" || code.len() < 3 || code.len() > 16 {
        return false;
    }
    let mut parts = code.split('_');
    let Some(first) = parts.next() else {
        return false;
    };
    if first.len() != 3 || !first.bytes().all(|b| b.is_ascii_lowercase()) {
        return false;
    }
    match (parts.next(), parts.next()) {
        (None, None) => true,
        (Some(sub), None) => {
            (2..=6).contains(&sub.len()) && sub.bytes().all(|b| b.is_ascii_lowercase())
        }
        _ => false,
    }
}

pub fn is_bundled(code: &str) -> bool {
    find_catalog(code).is_some_and(|p| p.bundled)
}

pub fn packs_dir(home: &Path) -> PathBuf {
    home.join("tessdata/packs")
}

pub fn merged_dir(home: &Path) -> PathBuf {
    home.join("tessdata/merged")
}

pub fn user_pack_path(home: &Path, code: &str) -> PathBuf {
    packs_dir(home).join(format!("{code}.traineddata"))
}

fn custom_index_path(home: &Path) -> PathBuf {
    packs_dir(home).join("custom.json")
}

fn read_custom(home: &Path) -> BTreeMap<String, CustomPack> {
    fs::read_to_string(custom_index_path(home))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_custom(home: &Path, map: &BTreeMap<String, CustomPack>) -> Result<()> {
    let dir = packs_dir(home);
    fs::create_dir_all(&dir)?;
    let mut tmp = NamedTempFile::new_in(&dir)?;
    serde_json::to_writer_pretty(tmp.as_file_mut(), map)?;
    tmp.as_file().sync_all()?;
    tmp.persist(custom_index_path(home))?;
    Ok(())
}

pub fn is_installed(home: &Path, code: &str) -> bool {
    valid_code(code) && (is_bundled(code) || user_pack_path(home, code).is_file())
}

pub fn installed_codes(home: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for p in &catalog().packs {
        if p.bundled || user_pack_path(home, &p.code).is_file() {
            out.push(p.code.clone());
        }
    }
    if let Ok(entries) = fs::read_dir(packs_dir(home)) {
        let mut extras = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(stem) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_suffix(".traineddata"))
            else {
                continue;
            };
            if valid_code(stem) && !out.iter().any(|c| c == stem) {
                extras.push(stem.to_string());
            }
        }
        extras.sort();
        out.extend(extras);
    }
    out
}

pub fn system_locale() -> Option<String> {
    SYSTEM_LOCALE.get_or_init(detect_system_locale).clone()
}

fn detect_system_locale() -> Option<String> {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(var)
            && let Some(norm) = normalize_locale(&val)
        {
            return Some(norm);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("/usr/bin/defaults")
            .args(["read", "-g", "AppleLocale"])
            .output()
            && out.status.success()
            && let Ok(raw) = String::from_utf8(out.stdout)
            && let Some(norm) = normalize_locale(&raw)
        {
            return Some(norm);
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
        let mut buf = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 {
            let raw = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            if let Some(norm) = normalize_locale(&raw) {
                return Some(norm);
            }
        }
    }
    None
}

pub(crate) fn normalize_locale(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .split(['.', '@'])
        .next()
        .unwrap_or_default()
        .trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("C")
        || trimmed.eq_ignore_ascii_case("POSIX")
    {
        return None;
    }
    Some(trimmed.replace('_', "-"))
}

pub(crate) fn match_locale(locale: &str) -> Option<&'static str> {
    let normalized = normalize_locale(locale)?.to_ascii_lowercase();
    let mut parts = normalized.split('-');
    let lang = parts.next()?;
    let second = parts.next();
    let third = parts.next();
    // Exact or two-segment tag match first (distinguishes zh-hans / zh-tw / zh-hk).
    let two = second.map(|s| format!("{lang}-{s}"));
    let lang_third = third.map(|s| format!("{lang}-{s}"));
    for candidate in [
        Some(normalized.as_str()),
        two.as_deref(),
        lang_third.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        for p in &catalog().packs {
            if p.locales.iter().any(|l| l == candidate) {
                return Some(p.code.as_str());
            }
        }
    }
    for p in &catalog().packs {
        if p.locales.iter().any(|l| l == lang) {
            return Some(p.code.as_str());
        }
    }
    None
}

pub(crate) fn locale_default(home: &Path, locale: Option<&str>) -> (String, Option<String>) {
    if let Some(loc) = locale
        && let Some(code) = match_locale(loc)
        && code != "eng"
    {
        if is_installed(home, code) {
            return (format!("eng,{code}"), None);
        }
        return ("eng".into(), Some(code.to_string()));
    }
    ("eng".into(), None)
}

pub fn default_languages(store: &Store) -> Result<String> {
    if let Some(saved) = store.setting("ocrLanguages")?.as_str() {
        let kept: Vec<&str> = saved
            .split([',', '+'])
            .map(str::trim)
            .filter(|c| !c.is_empty() && is_installed(store.home(), c))
            .collect();
        if !kept.is_empty() {
            let mut dedup = Vec::new();
            for c in kept {
                if !dedup.contains(&c) {
                    dedup.push(c);
                }
            }
            return Ok(dedup.join(","));
        }
    }
    Ok(locale_default(store.home(), system_locale().as_deref()).0)
}

pub fn validate_codes(home: &Path, raw: &str) -> Result<ResolvedLanguages> {
    let mut codes = Vec::new();
    for part in raw.split([',', '+']).map(str::trim) {
        if part.is_empty() {
            continue;
        }
        ensure!(
            valid_code(part),
            "Unsupported OCR language '{part}'. Choose installed OCR languages such as eng."
        );
        if !is_installed(home, part) {
            if let Some(meta) = find_catalog(part) {
                bail!(
                    "OCR language {} ({part}) is not installed. Install it in Settings → OCR languages or run `rowbin ocr-packs install {part}`.",
                    meta.name
                );
            }
            let avail = installed_codes(home).join(", ");
            bail!("Unsupported OCR language '{part}'. Choose installed OCR languages: {avail}");
        }
        if !codes.iter().any(|c| c == part) {
            codes.push(part.to_string());
        }
    }
    ensure!(!codes.is_empty(), "Choose at least one OCR language");
    ensure!(
        codes.len() <= MAX_ACTIVE_LANGUAGES,
        "Choose up to {MAX_ACTIVE_LANGUAGES} OCR languages at once"
    );
    let custom = read_custom(home);
    let mut uses_user_packs = false;
    let mut tag_parts = Vec::with_capacity(codes.len());
    for code in &codes {
        let user_path = user_pack_path(home, code);
        let is_user = !is_bundled(code) && user_path.is_file();
        if is_user {
            uses_user_packs = true;
        }
        if let Some(entry) = custom.get(code)
            && is_user
        {
            let short = &entry.sha256[..entry.sha256.len().min(8)];
            tag_parts.push(format!("{code}@{short}"));
        } else {
            tag_parts.push(code.clone());
        }
    }
    Ok(ResolvedLanguages {
        tess_arg: codes.join("+"),
        comma: codes.join(","),
        cache_tag: tag_parts.join("+"),
        codes,
        uses_user_packs,
    })
}

pub fn resolve(store: &Store, p: &Value) -> Result<ResolvedLanguages> {
    if let Some(explicit) = p["languages"].as_str() {
        validate_codes(store.home(), explicit)
    } else {
        let fallback = default_languages(store)?;
        validate_codes(store.home(), &fallback)
    }
}

pub fn stage_tessdata(home: &Path, resolved: &ResolvedLanguages) -> Result<Option<PathBuf>> {
    if !resolved.uses_user_packs {
        return Ok(None);
    }
    let bundled = assets()?.join("Resources/tessdata");
    let merged = merged_dir(home);
    fs::create_dir_all(&merged)?;
    for code in &resolved.codes {
        let filename = format!("{code}.traineddata");
        let user_src = user_pack_path(home, code);
        let src = if !is_bundled(code) && user_src.is_file() {
            user_src
        } else {
            bundled.join(&filename)
        };
        ensure!(
            src.is_file(),
            "OCR language pack '{code}' is missing from disk"
        );
        let dst = merged.join(&filename);
        link_or_copy(&src, &dst)?;
    }
    Ok(Some(merged))
}

fn link_or_copy(src: &Path, dst: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        if let Ok(existing) = fs::read_link(dst)
            && existing == src
        {
            return Ok(());
        }
        let _ = fs::remove_file(dst);
        if std::os::unix::fs::symlink(src, dst).is_ok() {
            return Ok(());
        }
    }
    #[cfg(not(unix))]
    {
        if let (Ok(sm), Ok(dm)) = (fs::metadata(src), fs::metadata(dst))
            && sm.len() == dm.len()
            && sm.modified().ok() == dm.modified().ok()
        {
            return Ok(());
        }
        let _ = fs::remove_file(dst);
        if fs::hard_link(src, dst).is_ok() {
            return Ok(());
        }
    }
    fs::copy(src, dst)?;
    Ok(())
}

pub fn list(store: &Store) -> Result<Value> {
    let home = store.home();
    let custom = read_custom(home);
    let configured = store
        .setting("ocrLanguages")?
        .as_str()
        .map(ToOwned::to_owned);
    let locale = system_locale();
    let (default_langs, mut recommended) = match configured.as_deref() {
        Some(raw) if validate_codes(home, raw).is_ok() => (validate_codes(home, raw)?.comma, None),
        _ => locale_default(home, locale.as_deref()),
    };
    if recommended.is_none()
        && let Some(loc) = locale.as_deref()
        && let Some(code) = match_locale(loc)
        && code != "eng"
        && !is_installed(home, code)
    {
        recommended = Some(code.to_string());
    }
    let mut packs = Vec::new();
    let mut installed_bytes: u64 = 0;
    let mut user_bytes: u64 = 0;
    for meta in &catalog().packs {
        let user_path = user_pack_path(home, &meta.code);
        let user_file = !meta.bundled && user_path.is_file();
        let installed = meta.bundled || user_file;
        let imported = custom.get(&meta.code).filter(|_| user_file);
        let bytes = if user_file {
            fs::metadata(&user_path)
                .map(|m| m.len())
                .unwrap_or(meta.bytes)
        } else {
            meta.bytes
        };
        if installed {
            installed_bytes += bytes;
            if !meta.bundled {
                user_bytes += bytes;
            }
        }
        packs.push(json!({
            "code": meta.code,
            "name": imported.map_or(meta.name.as_str(), |pack| pack.label.as_str()),
            "nativeName": meta.native_name,
            "script": meta.script,
            "rtl": meta.rtl,
            "cjk": meta.cjk,
            "bundled": meta.bundled,
            "installed": installed,
            "custom": imported.is_some(),
            "bytes": bytes,
        }));
    }
    for code in installed_codes(home) {
        if find_catalog(&code).is_some() {
            continue;
        }
        let path = user_pack_path(home, &code);
        let entry = custom.get(&code);
        let bytes = fs::metadata(&path)
            .map(|m| m.len())
            .unwrap_or_else(|_| entry.map_or(0, |e| e.bytes));
        installed_bytes += bytes;
        user_bytes += bytes;
        let label = entry
            .map(|e| e.label.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(code.as_str());
        packs.push(json!({
            "code": code,
            "name": label,
            "nativeName": label,
            "script": "other",
            "rtl": false,
            "cjk": false,
            "bundled": false,
            "installed": true,
            "custom": true,
            "bytes": bytes,
        }));
    }
    Ok(json!({
        "packs": packs,
        "defaultLanguages": default_langs,
        "configuredLanguages": configured,
        "systemLocale": locale,
        "recommendedPack": recommended,
        "installedBytes": installed_bytes,
        "userBytes": user_bytes,
    }))
}

fn download_base_url() -> Result<String> {
    if let Ok(raw) = std::env::var("ROWBIN_TESSDATA_BASE_URL")
        && !raw.trim().is_empty()
    {
        let validated = crate::mcp::validate_url(raw.trim())?;
        return Ok(validated.to_string().trim_end_matches('/').to_string());
    }
    Ok(format!(
        "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/{}",
        catalog().commit
    ))
}

pub async fn install(store: &Store, code: &str) -> Result<Value> {
    let code = code.trim();
    let meta =
        find_catalog(code).with_context(|| format!("Unknown catalog OCR language '{code}'"))?;
    if meta.bundled {
        return list(store);
    }
    let url = format!("{}/{}.traineddata", download_base_url()?, meta.code);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()?;
    let response = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("Cannot download OCR language pack for {}", meta.name))?;
    ensure!(
        response.status().is_success(),
        "Download failed for {} (HTTP {})",
        meta.name,
        response.status().as_u16()
    );
    let dir = packs_dir(store.home());
    fs::create_dir_all(&dir)?;
    let mut tmp = NamedTempFile::new_in(&dir)?;
    let mut hasher = Sha256::new();
    let mut total: usize = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.context("Interrupted while downloading OCR language pack")?;
        total += bytes.len();
        ensure!(
            total <= MAX_DOWNLOAD_BYTES,
            "OCR language pack exceeds the 32 MiB safety limit"
        );
        hasher.update(&bytes);
        tmp.as_file_mut().write_all(&bytes)?;
    }
    let digest = format!("{:x}", hasher.finalize());
    ensure!(
        digest == meta.sha256,
        "Checksum mismatch for {} OCR pack. Download discarded.",
        meta.name
    );
    tmp.as_file().sync_all()?;
    let dest = user_pack_path(store.home(), &meta.code);
    tmp.persist(&dest)?;
    let _ = fs::remove_file(merged_dir(store.home()).join(format!("{}.traineddata", meta.code)));
    let mut custom = read_custom(store.home());
    if custom.remove(&meta.code).is_some() {
        write_custom(store.home(), &custom)?;
    }
    list(store)
}

fn tesseract_exe() -> Result<PathBuf> {
    let root = assets()?;
    Ok(root.join(if cfg!(windows) {
        "bin/tesseract.exe"
    } else if cfg!(target_os = "linux") {
        "bin/tesseract"
    } else {
        "MacOS/tesseract"
    }))
}

fn probe_traineddata(dir: &Path, code: &str) -> Result<()> {
    let mut child = Command::new(tesseract_exe()?)
        .args(["stdin", "stdout", "--tessdata-dir"])
        .arg(dir)
        .args(["--psm", "6", "-l", code])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .context("Cannot start bundled Tesseract to verify language pack")?;
    {
        let mut stdin = child.stdin.take().unwrap();
        // Minimal 32x32 white grayscale PGM to verify Tesseract loads the LSTM model cleanly.
        stdin.write_all(b"P5\n32 32\n255\n")?;
        stdin.write_all(&[255u8; 32 * 32])?;
    }
    let status = child.wait()?;
    ensure!(
        status.success(),
        "The selected file is not a valid Tesseract 5 language pack for '{code}'"
    );
    Ok(())
}

pub fn import(store: &Store, file_path: &Path, code: &str, label: Option<&str>) -> Result<Value> {
    let code = code.trim().to_ascii_lowercase();
    ensure!(
        valid_code(&code),
        "Use a valid 3-letter language code (e.g. hye, isl, or srp_latn)"
    );
    ensure!(
        !is_bundled(&code),
        "Built-in OCR language '{code}' is already bundled with Rowbin"
    );
    let mut file = open_regular(file_path)?;
    let size = file.metadata()?.len();
    ensure!(
        size > 0 && size <= MAX_IMPORT_BYTES as u64,
        "Language pack file must be between 1 byte and 64 MiB"
    );
    let mut bytes = Vec::with_capacity(size as usize);
    (&mut file)
        .take(MAX_IMPORT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_IMPORT_BYTES,
        "Language pack file exceeds 64 MiB"
    );
    let probe_dir = tempfile::tempdir()?;
    fs::write(probe_dir.path().join(format!("{code}.traineddata")), &bytes)?;
    probe_traineddata(probe_dir.path(), &code)?;
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    let dir = packs_dir(store.home());
    fs::create_dir_all(&dir)?;
    let mut tmp = NamedTempFile::new_in(&dir)?;
    tmp.as_file_mut().write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(user_pack_path(store.home(), &code))?;
    let _ = fs::remove_file(merged_dir(store.home()).join(format!("{code}.traineddata")));
    let mut custom = read_custom(store.home());
    let display = label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| find_catalog(&code).map(|m| m.name.clone()))
        .unwrap_or_else(|| code.clone());
    custom.insert(
        code,
        CustomPack {
            label: display,
            sha256,
            bytes: bytes.len() as u64,
        },
    );
    write_custom(store.home(), &custom)?;
    list(store)
}

pub fn remove(store: &Store, code: &str) -> Result<Value> {
    let code = code.trim();
    ensure!(valid_code(code), "Unsupported OCR language '{code}'");
    ensure!(
        !is_bundled(code),
        "Built-in OCR language '{code}' cannot be removed"
    );
    let path = user_pack_path(store.home(), code);
    if path.exists() {
        fs::remove_file(&path)?;
    }
    let _ = fs::remove_file(merged_dir(store.home()).join(format!("{code}.traineddata")));
    let mut custom = read_custom(store.home());
    if custom.remove(code).is_some() {
        write_custom(store.home(), &custom)?;
    }
    if let Some(saved) = store.setting("ocrLanguages")?.as_str() {
        let remaining: Vec<&str> = saved
            .split([',', '+'])
            .map(str::trim)
            .filter(|c| !c.is_empty() && *c != code && is_installed(store.home(), c))
            .collect();
        let next = if remaining.is_empty() {
            "eng".to_string()
        } else {
            remaining.join(",")
        };
        if next != saved {
            store.set("ocrLanguages", &json!(next))?;
        }
    }
    list(store)
}

/// Map Tesseract OSD script names to catalog script categories so the UI can warn
/// when a scanned page's detected script isn't covered by the active languages.
pub fn script_covered(home: &Path, codes: &[String], osd_script: &str) -> bool {
    let target = match osd_script.to_ascii_lowercase().as_str() {
        "latin" => "latin",
        "cyrillic" => "cyrillic",
        "greek" => "greek",
        "arabic" => "arabic",
        "hebrew" => "hebrew",
        "han" | "hans" | "hant" | "japanese" | "hangul" => "cjk",
        "devanagari" => "devanagari",
        "thai" => "thai",
        _ => return true,
    };
    codes.iter().any(|c| match find_catalog(c) {
        Some(meta) => meta.script == target,
        // Custom imported packs have unknown script metadata; never show a false mismatch.
        None => is_installed(home, c),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn embedded_catalog_has_unique_valid_entries_and_bundled_eight() {
        let cat = catalog();
        assert_eq!(cat.packs.len(), 46);
        let mut seen = HashSet::new();
        let mut bundled = Vec::new();
        for p in &cat.packs {
            assert!(valid_code(&p.code), "invalid code {}", p.code);
            assert!(seen.insert(p.code.as_str()), "duplicate code {}", p.code);
            assert_eq!(p.sha256.len(), 64, "bad sha256 length for {}", p.code);
            assert!(
                p.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
                "non-hex sha256 for {}",
                p.code
            );
            assert!(p.bytes > 100_000, "unexpectedly small pack {}", p.code);
            if p.bundled {
                bundled.push(p.code.as_str());
            }
        }
        assert_eq!(
            bundled,
            vec!["eng", "rus", "deu", "fra", "spa", "por", "ita", "ukr"]
        );
    }

    #[test]
    fn locale_mapping_and_defaults_work_across_scripts() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(match_locale("en_US.UTF-8"), Some("eng"));
        assert_eq!(match_locale("ru_RU.UTF-8"), Some("rus"));
        assert_eq!(match_locale("de-DE"), Some("deu"));
        assert_eq!(match_locale("el_CY.UTF-8"), Some("ell"));
        assert_eq!(match_locale("zh_CN.UTF-8"), Some("chi_sim"));
        assert_eq!(match_locale("zh-Hant-TW"), Some("chi_tra"));
        assert_eq!(match_locale("ja_JP"), Some("jpn"));
        assert_eq!(match_locale("C.UTF-8"), None);

        assert_eq!(
            locale_default(tmp.path(), Some("en_US.UTF-8")),
            ("eng".into(), None)
        );
        assert_eq!(
            locale_default(tmp.path(), Some("ru_RU.UTF-8")),
            ("eng,rus".into(), None)
        );
        assert_eq!(
            locale_default(tmp.path(), Some("de_AT.UTF-8")),
            ("eng,deu".into(), None)
        );
        assert_eq!(
            locale_default(tmp.path(), Some("el_GR.UTF-8")),
            ("eng".into(), Some("ell".into()))
        );
        // Once installed in user packs, Greek becomes part of the locale default.
        fs::create_dir_all(packs_dir(tmp.path())).unwrap();
        fs::write(user_pack_path(tmp.path(), "ell"), b"dummy").unwrap();
        assert_eq!(
            locale_default(tmp.path(), Some("el_GR.UTF-8")),
            ("eng,ell".into(), None)
        );
    }

    #[test]
    fn valid_code_rejects_traversal_and_osd() {
        assert!(valid_code("eng"));
        assert!(valid_code("chi_sim"));
        assert!(valid_code("srp_latn"));
        assert!(!valid_code("osd"));
        assert!(!valid_code("../bad"));
        assert!(!valid_code("ENG"));
        assert!(!valid_code("en"));
    }
}
