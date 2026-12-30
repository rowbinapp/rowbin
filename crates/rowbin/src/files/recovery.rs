//! A rename and a SQLite commit cannot be atomic together. Persist intent
//! first. Startup reconciles metadata only, never replays a filesystem write.
use crate::{
    store::{FileStamp, canonical, open_regular},
    workspace,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use std::{fs, path::Path};

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    let has_document: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('file_moves') WHERE name='document')",
        [],
        |r| r.get(0),
    )?;
    if !has_document {
        db.execute_batch("ALTER TABLE file_moves ADD COLUMN document TEXT")?;
    }
    db.execute_batch("CREATE TABLE IF NOT EXISTS pending_moves(
        src TEXT PRIMARY KEY, dest TEXT UNIQUE NOT NULL, revision TEXT NOT NULL, fingerprint TEXT NOT NULL, metadata_only INTEGER NOT NULL
    );")?;
    let has_step: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('pending_moves') WHERE name='step')",
        [],
        |row| row.get(0),
    )?;
    if !has_step {
        db.execute_batch("ALTER TABLE pending_moves ADD COLUMN step TEXT")?;
    }
    Ok(())
}
fn finish(db: &Connection, path: &Path, dest: &Path, revision: &str) -> Result<()> {
    let src = path.to_string_lossy();
    let to = dest.to_string_lossy();
    db.execute(
        "INSERT INTO file_moves(src,dest,revision,document) VALUES(?,?,?,?)",
        params![src, to, revision, crate::links::document_id(db, path)?],
    )?;
    crate::projects::files::renamed(db, path, dest)?;
    db.execute("DELETE FROM recent WHERE path=?", [&to])?;
    for table in [
        "drafts",
        "local_heads",
        "versions",
        "proposals",
        "recent",
        "documents",
    ] {
        db.execute(
            &format!("UPDATE {table} SET path=? WHERE path=?"),
            params![to, src],
        )?;
    }
    db.execute("DELETE FROM pending_moves WHERE src=?", [src])?;
    Ok(())
}
pub(crate) fn recover(db: &Connection) -> Result<()> {
    let pending = db
        .prepare("SELECT src,dest,revision,fingerprint,metadata_only,step FROM pending_moves")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, bool>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (src, to, revision, fingerprint, metadata_only, step) in pending {
        let path = Path::new(&src);
        let dest = Path::new(&to);
        // Do not guess if a volume is offline. If a name has been reused,
        // retire the intent without moving drafts onto an unrelated file.
        if path.is_symlink() || matches!(path.try_exists(), Ok(true)) {
            db.execute("DELETE FROM pending_moves WHERE src=?", [&src])?;
            continue;
        }
        if !matches!(path.try_exists(), Ok(false)) || !canonical(dest).is_ok_and(|p| p == dest) {
            continue;
        }
        let Ok(stamp) = open_regular(dest).and_then(|f| FileStamp::read(&f)) else {
            continue;
        };
        if stamp.fingerprint() == fingerprint {
            finish(db, path, dest, &revision)?;
            let current = if metadata_only {
                stamp.revision()
            } else {
                revision
            };
            workspace::record(db, dest, &current, "move")?;
            if let Some(step) = step {
                let step: super::changesets::Step = serde_json::from_str(&step)?;
                step.moved(db, &current, stamp)?;
            }
        } else {
            db.execute("DELETE FROM pending_moves WHERE src=?", [&src])?;
        }
    }
    Ok(())
}

pub(super) fn publish(
    db: &mut Connection,
    path: &Path,
    dest: &Path,
    rev: &str,
    stamp: FileStamp,
    metadata_only: bool,
    step: Option<&super::changesets::Step>,
) -> Result<String> {
    let src = path.to_string_lossy();
    let to = dest.to_string_lossy();
    db.execute(
        "INSERT INTO pending_moves(src,dest,revision,fingerprint,metadata_only,step) VALUES(?,?,?,?,?,?)",
        params![src, to, rev, stamp.fingerprint(), metadata_only,step.map(serde_json::to_string).transpose()?],
    )?;
    let result = (|| -> Result<String> {
        let tx = db.transaction()?;
        finish(&tx, path, dest, rev)?;
        ensure!(
            FileStamp::read(&open_regular(path)?)? == stamp,
            "Conflict: file changed before move"
        );
        rename(path, dest).context("Move requires a free destination on the same volume")?;
        for dir in [path.parent(), dest.parent()].into_iter().flatten() {
            if let Ok(folder) = fs::File::open(dir) {
                let _ = folder.sync_all();
            }
        }
        // A metadata revision includes change time, which moves update.
        // Keep the source revision in file_moves so open tabs can match it.
        let current = if metadata_only {
            FileStamp::read(&open_regular(dest)?)?.revision()
        } else {
            rev.to_owned()
        };
        workspace::record(&tx, dest, &current, "move")?;
        if let Some(step) = step {
            let post = FileStamp::read(&open_regular(dest)?)?;
            ensure!(
                post.fingerprint() == stamp.fingerprint(),
                "Moved file changed. Restart to reconcile its history."
            );
            step.moved(&tx, &current, post)?;
        }
        tx.commit()
            .context("File moved. Restart Rowbin to recover its history.")?;
        Ok(current)
    })();
    if result.is_err() && path.exists() {
        db.execute("DELETE FROM pending_moves WHERE src=?", [&src])?;
    }
    result
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename(path: &Path, dest: &Path) -> Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let src = CString::new(path.as_os_str().as_bytes())?;
    let dst = CString::new(dest.as_os_str().as_bytes())?;
    // SAFETY: src and dst are live, NUL-terminated pathnames. Request
    // exclusive publication in the rename itself to avoid a check/write race.
    let rc = unsafe {
        #[cfg(target_os = "macos")]
        {
            libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL)
        }
        #[cfg(target_os = "linux")]
        {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                src.as_ptr(),
                libc::AT_FDCWD,
                dst.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        }
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
#[cfg(windows)]
fn rename(path: &Path, dest: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let encode = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let (src, dst) = (encode(path), encode(dest));
    // SAFETY: buffers are NUL-terminated and valid for the call. Zero flags
    // prohibit replacement and cross-volume copy/delete.
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn rename(_path: &Path, _dest: &Path) -> Result<()> {
    anyhow::bail!("Exclusive moves are unavailable on this platform")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, hash};
    use serde_json::json;
    #[test]
    fn interrupted_rename_reconciles_only_the_published_file() -> Result<()> {
        for stage in ["prepared", "published", "replaced"] {
            let temp = tempfile::tempdir()?;
            let home = temp.path().canonicalize()?;
            let src = home.join("before.txt");
            let to = home.join("after.txt");
            fs::write(&src, "before")?;
            let store = Store::start(&home)?;
            let meta = store.files("stat", &json!({"path":src}))?;
            let id = meta["fileId"].clone();
            let edited = store.files(
                "edit",
                &json!({"path":src,"revision":hash(b"before"),
                "changes":[{"type":"appendText","value":"!"}]}),
            )?;
            let stamp = FileStamp::read(&open_regular(&src)?)?;
            store.db()?.execute(
                "INSERT INTO pending_moves(src,dest,revision,fingerprint,metadata_only) VALUES(?,?,?,?,0)",
                params![
                    src.to_str(),
                    to.to_str(),
                    edited["revision"].as_str(),
                    stamp.fingerprint()
                ],
            )?;
            drop(store);
            if stage != "prepared" {
                rename(&src, &to)?;
            }
            if stage == "replaced" {
                fs::write(&to, "unrelated")?;
            }
            let store = Store::start(&home)?;
            assert_eq!(
                store
                    .db()?
                    .query_row("SELECT count(*) FROM pending_moves", [], |r| r
                        .get::<_, i64>(0))?,
                0
            );
            let current = if stage == "published" { &to } else { &src };
            let meta = store.files("stat", &json!({"path":current}))?;
            assert_eq!(id, meta["fileId"]);
            assert_eq!(meta["dirty"], true);
            assert_eq!(meta["conflict"], stage == "replaced");
            if stage == "replaced" {
                assert_eq!(fs::read_to_string(&to)?, "unrelated");
            }
            if stage == "prepared" {
                assert!(!to.exists());
            }
        }
        Ok(())
    }
}
