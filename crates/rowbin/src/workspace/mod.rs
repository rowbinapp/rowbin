//! Internal workspace contracts. A client supplies a session, never a path
//! or bearer credential as evidence of authority. Storage adapters check the
//! expected revision and session again at publication, in one transaction.
mod local;
#[cfg(test)]
mod tests;
pub(crate) use local::{LocalFile, migrate, record, record_event};

use crate::formats::{self, Change};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Session {
    pub workspace: String,
    pub actor: String,
    pub version: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileKey {
    pub workspace: String,
    pub id: String,
}

pub(crate) struct Document {
    pub file: FileKey,
    pub kind: String,
    pub revision: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Event {
    pub seq: i64,
    pub file_id: String,
    pub action: String,
    pub revision: String,
}

pub(crate) trait Authorization {
    fn authorize(&self, session: &Session) -> Result<()>;
}
pub(crate) trait Storage: Authorization {
    fn read(&self, session: &Session, file: &FileKey) -> Result<Document>;
    /// Commit a recoverable version with compare-and-swap semantics.
    fn commit(&self, session: &Session, base: &Document, bytes: &[u8]) -> Result<Value>;
}
pub(crate) trait Changes: Authorization {
    fn since(&self, session: &Session, after: Option<i64>) -> Result<(i64, Vec<Event>)>;
}
pub(crate) trait Index: Authorization {
    fn search(&self, session: &Session, query: &Value) -> Result<Value>;
}
pub(crate) trait ModelService: Authorization {
    fn generate(
        &self,
        session: &Session,
        prompt: &str,
        stream: bool,
    ) -> impl Future<Output = Result<String>> + Send;
}

/// Shared agent edits always become recoverable working versions. Publishing
/// an original is a separate reviewed operation.
pub(crate) fn edit(
    storage: &impl Storage,
    session: &Session,
    file: &FileKey,
    expected: &str,
    edits: Option<&[Change]>,
) -> Result<Value> {
    storage.authorize(session)?;
    ensure!(
        session.workspace == file.workspace,
        "File outside this workspace"
    );
    let doc = storage.read(session, file)?;
    ensure!(
        doc.file == *file && doc.revision == expected,
        "Conflict: file changed. Check status again."
    );
    let bytes = if let Some(edits) = edits {
        ensure!(
            (1..=10000).contains(&edits.len()),
            "Provide 1 to 10000 edits"
        );
        formats::apply(&doc.kind, &doc.bytes, edits)?.0
    } else {
        doc.bytes.clone()
    };
    storage.commit(session, &doc, &bytes)
}

pub(crate) async fn infer(
    model: &(impl ModelService + Sync),
    session: &Session,
    prompt: &str,
    stream: bool,
) -> Result<String> {
    model.authorize(session)?;
    let result = model.generate(session, prompt, stream).await?;
    model.authorize(session)?;
    Ok(result)
}
