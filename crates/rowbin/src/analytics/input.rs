//! The broker fingerprints the open file, never a path supplied to the engine.
//! Cache only layout and revision metadata. A page turn shouldn't hash a GB again.
use crate::{
    formats::{self, table},
    store::{Snapshot, open_regular},
};
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, Metadata},
    io::{BufWriter, Read, Seek, Write},
    os::unix::fs::{FileExt, MetadataExt},
    path::Path,
    sync::Mutex,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    dev: u64,
    ino: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl From<Metadata> for Identity {
    fn from(m: Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            size: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Grid {
    rows: usize,
    width: usize,
    blank: bool,
    delimiter: u8,
}

// A streaming record scan keeps the editor's row/column limits independent
// of file size. It also recognizes empty records outside quoted fields.
// DuckDB skips physical blank records. For files containing them, the
// worker receives a private stream with explicit quoted empty fields.
fn scan(
    file: &File,
    mut copy: Option<&mut dyn Write>,
    stop: &CancellationToken,
) -> Result<(String, Grid)> {
    let mut buffer = vec![0; 256 * 1024];
    let mut input = file;
    input.rewind()?;
    let mut digest = Sha256::new();
    let mut grid = Grid::default();
    let (mut quoted, mut cr, mut fields, mut content) = (false, false, 1, false);
    loop {
        ensure!(!stop.is_cancelled(), "Cancelled");
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        let bytes = &buffer[..n];
        if copy.is_none() {
            digest.update(bytes);
        }
        if grid.delimiter == 0 {
            grid.delimiter = table::delimiter(bytes);
        }
        let mut start = 0;
        for (i, &b) in bytes.iter().enumerate() {
            if cr && b == b'\n' {
                cr = false;
                continue;
            }
            cr = false;
            if !quoted && matches!(b, b'\r' | b'\n') {
                cr = b == b'\r';
                if !content {
                    grid.blank = true;
                    if let Some(out) = copy.as_mut() {
                        out.write_all(&bytes[start..i])?;
                        out.write_all(b"\"\"")?;
                        start = i;
                    }
                }
                grid.rows += 1;
                grid.width = grid.width.max(fields);
                fields = 1;
                content = false;
            } else {
                content = true;
                if b == b'"' {
                    quoted = !quoted;
                } else if !quoted && b == grid.delimiter {
                    fields += 1;
                }
            }
        }
        if let Some(out) = copy.as_mut() {
            out.write_all(&bytes[start..])?;
        }
    }
    if content {
        grid.rows += 1;
        grid.width = grid.width.max(fields);
    }
    input.rewind()?;
    Ok((format!("{:x}", digest.finalize()), grid))
}

#[derive(Clone)]
struct Profile {
    id: Identity,
    csv: bool,
    revision: String,
    grid: Grid,
}
static RECENT: Mutex<Vec<Profile>> = Mutex::new(Vec::new());

pub(crate) struct Dataset {
    file: File,
    profile: Profile,
}
impl Dataset {
    pub fn detect(
        path: &Path,
        kind: &str,
        stop: &CancellationToken,
        force: bool,
    ) -> Result<Option<Self>> {
        let csv = kind == "csv";
        if !force && csv && (!path.try_exists()? || path.symlink_metadata()?.len() < 16_384) {
            return Ok(None);
        }
        let file = open_regular(path)?;
        let id = Identity::from(file.metadata()?);
        let existing = RECENT
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.id == id && p.csv == csv)
            .cloned();
        let profile = if let Some(p) = existing {
            p
        } else {
            let (revision, grid) = if csv {
                scan(&file, None, stop)?
            } else {
                let mut hash = Sha256::new();
                let mut pos = 0;
                let mut buf = vec![0; 256 * 1024];
                while pos < id.size {
                    ensure!(!stop.is_cancelled(), "Cancelled");
                    let n = file.read_at(&mut buf, pos)?;
                    ensure!(n > 0, "Dataset changed. Reopen it.");
                    hash.update(&buf[..n]);
                    pos += n as u64;
                }
                (format!("{:x}", hash.finalize()), Grid::default())
            };
            ensure!(
                Identity::from(file.metadata()?) == id,
                "Dataset changed. Reopen it."
            );
            let p = Profile {
                id,
                csv,
                revision,
                grid,
            };
            let mut recent = RECENT.lock().unwrap();
            if recent.len() >= 128 {
                recent.remove(0);
            }
            recent.push(p.clone());
            p
        };
        if !force
            && csv
            && id.size <= formats::MAX_FILE as u64
            && table::fits_grid(profile.grid.rows, profile.grid.width)
        {
            return Ok(None);
        }
        Ok(Some(Self { file, profile }))
    }
    pub fn revision(&self) -> &str {
        &self.profile.revision
    }
    pub fn size(&self) -> u64 {
        self.profile.id.size
    }
    pub fn verify(&self, path: &Path) -> Result<()> {
        ensure!(
            Identity::from(self.file.metadata()?) == self.profile.id
                && Identity::from(open_regular(path)?.metadata()?) == self.profile.id,
            "Dataset changed. Reopen it."
        );
        Ok(())
    }
    fn prepare(&self, stop: &CancellationToken) -> Result<File> {
        if !self.profile.grid.blank {
            return Ok(self.file.try_clone()?);
        }
        let mut out = tempfile::tempfile()?;
        {
            let mut writer = BufWriter::new(&out);
            scan(&self.file, Some(&mut writer), stop)?;
            writer.flush()?;
        }
        out.rewind()?;
        Ok(out)
    }
}

pub(super) fn prepare(
    s: &Snapshot,
    stop: &CancellationToken,
) -> Result<(File, Option<super::CsvLayout>)> {
    let (file, grid) = if let Some(d) = &s.dataset {
        d.verify(&s.path)?;
        (d.prepare(stop)?, d.profile.grid)
    } else {
        // A mixed join must see exactly the approved working copy, including
        // unsaved edits. Never reopen its disk original behind the editor.
        let mut f = tempfile::tempfile()?;
        f.write_all(&s.bytes)?;
        let (_, grid) = scan(&f, None, stop)?;
        if grid.blank {
            let mut normalized = tempfile::tempfile()?;
            scan(&f, Some(&mut normalized), stop)?;
            normalized.rewind()?;
            f = normalized;
        }
        (f, grid)
    };
    let csv = if s.kind == "csv" {
        ensure!(grid.rows > 0 && grid.width > 0, "The CSV is empty");
        Some(super::CsvLayout {
            sep: grid.delimiter,
            rows: grid.rows - 1,
            width: grid.width,
        })
    } else {
        None
    };
    Ok((file, csv))
}
