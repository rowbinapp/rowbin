use super::{super::local, ChangeSet, Folder, Kind, Row, Source, access};
use crate::store::{FileStamp, Store, open_regular, required};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};
use unicode_normalization::UnicodeNormalization;

impl Folder {
    pub(super) fn read(path: &Path) -> Result<Self> {
        ensure!(
            path.is_dir() && !path.is_symlink() && path.canonicalize()? == path,
            "Folder changed or unavailable"
        );
        #[cfg(unix)]
        let key = {
            use std::os::unix::fs::MetadataExt;
            let info = path.metadata()?;
            [info.dev(), info.ino()]
        };
        #[cfg(windows)]
        let key = {
            let info = crate::windows::identity(&crate::windows::open(path, true)?)?;
            [info.volume, info.index]
        };
        Ok(Self {
            path: path.to_owned(),
            key,
        })
    }
    fn nearest(path: &Path) -> Result<Self> {
        for dir in path.ancestors().skip(1) {
            if dir.try_exists()? {
                return Self::read(dir);
            }
            ensure!(!dir.is_symlink(), "Cannot follow symlinks");
        }
        anyhow::bail!("Destination has no accessible parent")
    }
}

pub(super) fn local_path(p: &Value, name: &str) -> Result<PathBuf> {
    ensure!(!name.is_empty(), "Choose a filename");
    let path = Path::new(name);
    ensure!(
        !path.components().any(|c| matches!(c, Component::ParentDir)),
        "Choose a path without traversal"
    );
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        Path::new(required(p, "cwd")?).join(path)
    };
    let absolute: PathBuf = absolute.components().collect();
    #[cfg(any(windows, target_os = "macos"))]
    let mut absolute = absolute;
    // Darwin's system aliases are used by shell commands and native pickers.
    // Accept only those known mappings, never an arbitrary user-created link.
    #[cfg(target_os = "macos")]
    for dir in ["/var", "/tmp", "/etc"] {
        if let Ok(rest) = absolute.strip_prefix(dir) {
            let target = Path::new("/private").join(&dir[1..]);
            ensure!(
                Path::new(dir).canonicalize()? == target,
                "Folder alias changed"
            );
            absolute = target.join(rest);
            break;
        }
    }
    #[cfg(windows)]
    {
        // The native API uses verbatim paths internally. Normalize ordinary
        // drive-letter paths only after checking every existing component.
        safe_parts(&absolute)?;
        let base = absolute
            .ancestors()
            .find(|p| p.exists())
            .context("Folder unavailable")?;
        absolute = if base == absolute {
            base.canonicalize()?
        } else {
            base.canonicalize()?.join(absolute.strip_prefix(base)?)
        };
    }
    Ok(absolute)
}

pub(super) fn paths(store: &Store, row: &Row) -> Result<()> {
    for name in std::iter::once(&row.path).chain(row.to.iter()) {
        path(store, name)?;
    }
    Ok(())
}

pub(super) fn path(store: &Store, name: &Path) -> Result<()> {
    ensure!(
        name.is_absolute() && name.file_name().is_some() && !local::private(store, name),
        "Choose an absolute path outside private Rowbin files"
    );
    safe_parts(name)
}

// Inspect ancestors without resolving user-controlled links. A missing
// directory must be an explicit, reviewed operation before publication.
fn safe_parts(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for part in path.components() {
        ensure!(
            !matches!(part, Component::CurDir | Component::ParentDir),
            "Choose a path without traversal"
        );
        current.push(part);
        #[cfg(windows)]
        if let Component::Prefix(prefix) = part {
            use std::path::Prefix;
            ensure!(
                matches!(
                    prefix.kind(),
                    Prefix::Disk(_)
                        | Prefix::VerbatimDisk(_)
                        | Prefix::UNC(_, _)
                        | Prefix::VerbatimUNC(_, _)
                ),
                "Choose a regular path"
            );
        }
        if let Component::Normal(name) = part {
            let s = name.to_str().context("Unsupported filename")?;
            ensure!(
                !s.chars().any(char::is_control),
                "Control characters are not allowed in names"
            );
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                let base = s
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .trim_end()
                    .to_ascii_uppercase();
                let reserved = matches!(
                    base.as_str(),
                    "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
                ) || ["COM", "LPT"].iter().any(|prefix| {
                    base.strip_prefix(prefix)
                        .is_some_and(|n| n.chars().count() == 1 && "123456789¹²³".contains(n))
                });
                ensure!(
                    !reserved
                        && !s.contains([':', '*', '?', '"', '<', '>', '|'])
                        && !s.ends_with(['.', ' ']),
                    "Invalid Windows name"
                );
                match current.symlink_metadata() {
                    Ok(meta) => ensure!(
                        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                        "Cannot follow reparse points"
                    ),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e.into()),
                }
            }
            #[cfg(not(windows))]
            ensure!(!current.is_symlink(), "Cannot follow symlinks");
        }
    }
    Ok(())
}

fn expand(rows: &mut Vec<Row>) -> Result<()> {
    let mut names: HashSet<PathBuf> = rows
        .iter()
        .filter(|r| r.kind == Kind::Mkdir)
        .map(|r| r.path.clone())
        .collect();
    let mut folders = rows.iter().filter(|r| r.kind == Kind::Mkdir).count();
    let mut result = Vec::new();
    for row in rows.drain(..) {
        if row.kind == Kind::Mkdir {
            let mut parents = vec![];
            for dir in row.path.ancestors().skip(1) {
                if dir.try_exists()? || !names.insert(dir.to_owned()) {
                    break;
                }
                folders += 1;
                ensure!(
                    folders <= 100,
                    "At most 100 folders, including required parents"
                );
                parents.push(Row {
                    path: dir.to_owned(),
                    ..row.clone()
                });
            }
            result.extend(parents.into_iter().rev());
        }
        result.push(row);
    }
    *rows = result;
    Ok(())
}

fn inspect(store: &Store, owner: Option<&access::Owner>, path: &Path) -> Result<(Source, String)> {
    let parent = Folder::read(path.parent().context("Choose a regular file")?)?;
    let stamp = FileStamp::read(&open_regular(path)?)?;
    let mut p = json!({"path":path,"metadataFallback":true});
    if let Some(owner) = owner {
        owner.attach(&mut p);
    }
    let info = store.files("stat", &p)?;
    ensure!(
        info["conflict"] != true,
        "Resolve the working copy conflict first"
    );
    ensure!(
        FileStamp::read(&open_regular(path)?)? == stamp,
        "Source changed on disk"
    );
    let source = Source {
        file_id: required(&info, "fileId")?.into(),
        stamp: stamp.revision(),
        parent,
        dirty: info["dirty"] == true,
        local_version: info["localVersion"].as_str().map(String::from),
    };
    Ok((source, required(&info, "revision")?.to_owned()))
}
fn check(store: &Store, owner: Option<&access::Owner>, row: &mut Row, new: bool) -> Result<()> {
    paths(store, row)?;
    if row.kind == Kind::Move {
        let (source, revision) = inspect(store, owner, &row.path)
            .map_err(|e| anyhow::anyhow!("Source unavailable. {e}"))?;
        // Only a new proposal may bind a file. An unavailable source must
        // never become an approval for a replacement at the same path.
        if new {
            row.source = Some(source.clone());
            row.revision.get_or_insert_with(|| revision.clone());
        }
        ensure!(
            row.source.as_ref() == Some(&source) && row.revision.as_ref() == Some(&revision),
            "Source changed. Prepare a new proposal."
        );
    }
    let parent = Folder::nearest(row.dest())?;
    ensure!(
        row.parent.get_or_insert(parent.clone()) == &parent,
        "Destination folder changed"
    );
    if row.kind == Kind::Move {
        ensure!(row.path != row.dest(), "Already at this destination");
        ensure!(
            row.path
                .extension()
                .unwrap_or_default()
                .eq_ignore_ascii_case(row.dest().extension().unwrap_or_default()),
            "Keep the original file extension"
        );
        let source = row.source.as_ref().context("Source unavailable")?;
        ensure!(
            source.parent.key[0] == parent.key[0],
            "Move within the same volume"
        );
    }
    let db = store.db()?;
    local::unused(&db, row.dest())?;
    if row.kind == Kind::Move {
        let collision: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM project_files a JOIN project_files b
             ON a.project=b.project WHERE a.path=? AND b.path=?)",
            rusqlite::params![row.path.to_str(), row.dest().to_str()],
            |r| r.get(0),
        )?;
        ensure!(!collision, "The destination already has a project record");
    }
    Ok(())
}

// The OS still enforces exclusive publication. Check aliases up front so
// the reviewer can correct clashes between two as-yet nonexistent paths.
fn key(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(any(target_os = "macos", windows)) {
        s.nfc().collect::<String>().to_lowercase()
    } else {
        s.to_string()
    }
}

pub(super) fn review(store: &Store, set: &mut ChangeSet) -> Result<()> {
    validate(store, set, false)
}

pub(super) fn prepare(store: &Store, set: &mut ChangeSet) -> Result<()> {
    expand(&mut set.rows)?;
    validate(store, set, true)
}

fn validate(store: &Store, set: &mut ChangeSet, new: bool) -> Result<()> {
    let grant = set.grant(store)?;
    let mut dests = HashMap::<String, usize>::new();
    let mut sources = HashMap::<String, usize>::new();
    for row in &mut set.rows {
        row.warnings = warnings(&*store.db()?, row)?;
        row.conflict = grant
            .as_ref()
            .map_or(Ok(()), |g| access::authorize(g, row))
            .and_then(|_| check(store, set.owner.as_ref(), row, new))
            .err()
            .map(|e| e.to_string());
        if row.selected {
            *dests.entry(key(row.dest())).or_default() += 1;
            if row.kind == Kind::Move {
                *sources.entry(key(&row.path)).or_default() += 1;
            }
        }
    }
    for row in &mut set.rows {
        if dests.get(&key(row.dest())).copied().unwrap_or(0) > usize::from(row.selected) {
            row.conflict = Some("Two operations use this destination".into());
        } else if row.kind == Kind::Move
            && sources.get(&key(&row.path)).copied().unwrap_or(0) > usize::from(row.selected)
        {
            row.conflict = Some("Choose one move for this file".into());
        }
    }
    let mut folders = HashSet::new();
    for i in order(set) {
        let row = &mut set.rows[i];
        if row.conflict.is_some() {
            continue;
        }
        let Some(parent) = row.dest().parent() else {
            continue;
        };
        if !parent.is_dir() && !folders.contains(parent) {
            row.conflict = Some("Select a valid parent folder creation first".into());
        } else if row.kind == Kind::Mkdir && row.selected {
            folders.insert(row.path.clone());
        }
    }
    Ok(())
}
pub(super) fn order(set: &ChangeSet) -> Vec<usize> {
    let mut indices: Vec<_> = (0..set.rows.len()).collect();
    indices.sort_by_key(|&i| {
        if set.rows[i].kind == Kind::Mkdir {
            set.rows[i].path.components().count()
        } else {
            usize::MAX
        }
    });
    indices
}

pub(super) fn warnings(db: &rusqlite::Connection, row: &Row) -> Result<Vec<String>> {
    if row.kind == Kind::Mkdir {
        return Ok(vec![]);
    }
    let mut warnings = crate::projects::files::leaving(db, &row.path, row.dest())?;
    let shares = crate::store::json_rows(db, "SELECT body FROM shares ORDER BY id", [])?;
    for g in shares {
        let root = Path::new(required(&g, "root")?);
        if !row.path.starts_with(root) && row.dest().starts_with(root) {
            warnings.push(format!(
                "Enters a folder shared with {} ({})",
                required(&g, "client")?,
                required(&g, "name")?
            ));
        }
    }
    Ok(warnings)
}
