//! Content is immutable and shared across documents in one profile. A version
//! names a complete byte sequence, never a parent version or a file on disk.
use crate::formats::MAX_FILE;
use anyhow::{Context, Result, ensure};
use fastcdc::v2020::FastCDC;
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use std::borrow::Cow;

const MIN: usize = 4096;
const TARGET: usize = 16 * 1024;
const MAX: usize = 64 * 1024;
const DAMAGED: &str = "Stored version is damaged";

pub(super) fn migrate(db: &Connection) -> Result<()> {
    // Keep old BLOBs in place. A null raw_size denotes an unencoded snapshot.
    let upgraded: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('version_content') WHERE name='raw_size')",
        [],
        |row| row.get(0),
    )?;
    if !upgraded {
        db.execute_batch(
            "ALTER TABLE version_content ADD COLUMN raw_size INTEGER;
             ALTER TABLE version_content ADD COLUMN parts INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    // Both retention passes can delete versions directly. Only the last
    // reference to a document or a repeated chunk releases its bytes.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS version_chunks(
            digest BLOB PRIMARY KEY NOT NULL CHECK(length(digest)=32),
            raw_size INTEGER NOT NULL, body BLOB NOT NULL);
         CREATE TABLE IF NOT EXISTS version_parts(
            content TEXT NOT NULL REFERENCES version_content(digest) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL, chunk BLOB NOT NULL REFERENCES version_chunks(digest),
            PRIMARY KEY(content,ordinal)) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS parts_by_chunk ON version_parts(chunk);
         CREATE TRIGGER IF NOT EXISTS release_version AFTER DELETE ON versions
         BEGIN
            DELETE FROM version_content WHERE digest=OLD.digest
                AND NOT EXISTS(SELECT 1 FROM versions WHERE digest=OLD.digest);
         END;
         CREATE TRIGGER IF NOT EXISTS release_chunk AFTER DELETE ON version_parts
         BEGIN
            DELETE FROM version_chunks WHERE digest=OLD.chunk
                AND NOT EXISTS(SELECT 1 FROM version_parts WHERE chunk=OLD.chunk);
         END;",
    )?;
    // Seed once from legacy content. The payloads are immutable, so insert
    // and delete triggers (including cascades) keep the total transactional
    // without scanning up to 2 GB of history on every save or eviction.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS version_usage(
            id INTEGER PRIMARY KEY CHECK(id=1), bytes INTEGER NOT NULL CHECK(bytes>=0));
         INSERT INTO version_usage SELECT 1,
            (SELECT coalesce(sum(length(body)+32*parts),0) FROM version_content) +
            (SELECT coalesce(sum(length(body)),0) FROM version_chunks)
            WHERE NOT EXISTS(SELECT 1 FROM version_usage);
         CREATE TRIGGER IF NOT EXISTS add_content_bytes AFTER INSERT ON version_content
         BEGIN
            UPDATE version_usage SET bytes=bytes+length(NEW.body)+32*NEW.parts;
         END;
         CREATE TRIGGER IF NOT EXISTS remove_content_bytes AFTER DELETE ON version_content
         BEGIN
            UPDATE version_usage SET bytes=bytes-length(OLD.body)-32*OLD.parts;
         END;
         CREATE TRIGGER IF NOT EXISTS add_chunk_bytes AFTER INSERT ON version_chunks
         BEGIN
            UPDATE version_usage SET bytes=bytes+length(NEW.body);
         END;
         CREATE TRIGGER IF NOT EXISTS remove_chunk_bytes AFTER DELETE ON version_chunks
         BEGIN
            UPDATE version_usage SET bytes=bytes-length(OLD.body);
         END;",
    )?;
    Ok(())
}

/// Count stored payloads and each 32-byte entry in the ordered manifest once.
/// Drafts, SQLite indexes, free pages and the WAL are outside the content cap.
pub(super) fn usage(db: &Connection) -> Result<i64> {
    Ok(
        db.query_row("SELECT bytes FROM version_usage WHERE id=1", [], |r| {
            r.get(0)
        })?,
    )
}

// Each block is independently decodable. Only store zlib when it is strictly
// smaller than the original. Equal lengths always mean verbatim bytes.
fn encode<'a>(input: &'a [u8], encoder: &mut Compress, scratch: &'a mut [u8]) -> Result<&'a [u8]> {
    if input.len() < 12 {
        return Ok(input);
    }
    encoder.reset();
    let status = encoder.compress(input, &mut scratch[..input.len()], FlushCompress::Finish)?;
    let written = encoder.total_out() as usize;
    if status == Status::StreamEnd && written < input.len() {
        Ok(&scratch[..written])
    } else {
        Ok(input)
    }
}

fn decode(input: &[u8], size: usize) -> Result<Cow<'_, [u8]>> {
    if input.len() == size {
        return Ok(Cow::Borrowed(input));
    }
    ensure!(input.len() < size && size <= MAX, DAMAGED);
    let mut decoder = Decompress::new(true);
    let mut result = vec![0; size];
    let status = decoder
        .decompress(input, &mut result, FlushDecompress::Finish)
        .context(DAMAGED)?;
    ensure!(
        status == Status::StreamEnd
            && decoder.total_in() == input.len() as u64
            && decoder.total_out() == size as u64,
        DAMAGED
    );
    Ok(Cow::Owned(result))
}

pub(super) fn put(db: &Connection, digest: &str, body: &[u8]) -> Result<()> {
    ensure!(body.len() <= MAX_FILE, "Version exceeds 64 MiB");
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM version_content WHERE digest=?)",
        [digest],
        |r| r.get::<_, bool>(0),
    )? {
        // Verify a pre-overwrite backup without allocating another whole file.
        let mut remaining = body;
        return visit(db, digest, |size, piece| {
            ensure!(size == body.len(), DAMAGED);
            remaining = remaining.strip_prefix(piece).context(DAMAGED)?;
            Ok(())
        });
    }
    let chunks = FastCDC::new(body, MIN, TARGET, MAX).collect::<Vec<_>>();
    let mut encoder = Compress::new(Compression::fast(), true);
    let mut scratch = vec![0; body.len().min(MAX)];
    if chunks.len() <= 1 {
        let payload = encode(body, &mut encoder, &mut scratch)?;
        db.execute(
            "INSERT INTO version_content(digest,body,raw_size) VALUES(?,?,?)",
            params![digest, payload, body.len() as i64],
        )?;
        return Ok(());
    }
    db.execute(
        "INSERT INTO version_content(digest,body,raw_size,parts) VALUES(?,X'',?,?)",
        params![digest, body.len() as i64, chunks.len() as i64],
    )?;
    let mut find = db.prepare("SELECT raw_size,body FROM version_chunks WHERE digest=?")?;
    let mut insert =
        db.prepare("INSERT INTO version_chunks(digest,raw_size,body) VALUES(?,?,?)")?;
    let mut link = db.prepare("INSERT INTO version_parts(content,ordinal,chunk) VALUES(?,?,?)")?;
    for (i, chunk) in chunks.into_iter().enumerate() {
        let bytes = &body[chunk.offset..chunk.offset + chunk.length];
        let id: [u8; 32] = Sha256::digest(bytes).into();
        let mut rows = find.query([&id])?;
        if let Some(row) = rows.next()? {
            ensure!(
                row.get::<_, u32>(0)? as usize == bytes.len()
                    && decode(row.get_ref(1)?.as_blob()?, bytes.len())?.as_ref() == bytes,
                DAMAGED
            );
        } else {
            let payload = encode(bytes, &mut encoder, &mut scratch)?;
            insert.execute(params![id, bytes.len() as i64, payload])?;
        }
        link.execute(params![digest, i as i64, id])?;
    }
    Ok(())
}

pub(super) fn read(db: &Connection, digest: &str) -> Result<Vec<u8>> {
    let mut result = Vec::new();
    visit(db, digest, |size, piece| {
        if result.is_empty() {
            result.reserve_exact(size);
        }
        result.extend_from_slice(piece);
        Ok(())
    })?;
    Ok(result)
}

fn visit(
    db: &Connection,
    digest: &str,
    mut accept: impl FnMut(usize, &[u8]) -> Result<()>,
) -> Result<()> {
    let mut get = db.prepare("SELECT raw_size,parts,body FROM version_content WHERE digest=?")?;
    let mut rows = get.query([digest])?;
    let row = rows.next()?.context(DAMAGED)?;
    let inline = row.get_ref(2)?.as_blob()?;
    let size = row
        .get::<_, Option<u32>>(0)?
        .map_or(inline.len(), |n| n as usize);
    let count = row.get::<_, u32>(1)? as usize;
    ensure!(size <= MAX_FILE, DAMAGED);
    if count == 0 {
        return accept(size, &decode(inline, size)?);
    }
    ensure!(inline.is_empty() && count <= MAX_FILE / MIN + 1, DAMAGED);
    let mut query = db.prepare(
        "SELECT p.ordinal,c.raw_size,c.body FROM version_parts p
         JOIN version_chunks c ON c.digest=p.chunk WHERE p.content=? ORDER BY p.ordinal",
    )?;
    let mut parts = query.query([digest])?;
    let mut total = 0;
    for i in 0..count {
        let part = parts.next()?.context(DAMAGED)?;
        let len = part.get::<_, u32>(1)? as usize;
        ensure!(
            part.get::<_, u32>(0)? as usize == i && (1..=MAX).contains(&len) && total + len <= size,
            DAMAGED
        );
        accept(size, &decode(part.get_ref(2)?.as_blob()?, len)?)?;
        total += len;
    }
    ensure!(parts.next()?.is_none() && total == size, DAMAGED);
    Ok(())
}
