//! Persisted index state.
//!
//! The snapshot holds what is expensive to recompute: every file's parse output (units, term
//! counts, call and base names, imports) keyed by path, size, modification time and content hash.
//! Derived structures (BM25 postings, symbol tables, the graph) are rebuilt on open, which is
//! fast and keeps the format small and simple.
//!
//! Layout: 8-byte magic, u32 format version (little endian), 32-byte SHA-256 of the payload,
//! then the bincode payload. A snapshot with another magic, format, engine version or a bad
//! checksum is rejected and the engine re-parses. Writes go to a temporary file in the same
//! directory, are flushed to disk, then renamed over the old snapshot, so a crash never leaves a
//! torn snapshot behind.

use crate::error::{Error, Result};
use crate::model::{Span, UnitKind};
use crate::parse::Import;
use crate::text::Interner;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"HKCTX\0\0\x01";
/// Bump when the payload layout or the parse output changes meaning.
pub const FORMAT_VERSION: u32 = 1;
/// File name inside the index directory.
pub const FILE_NAME: &str = "context-v1.bin";

/// One indexed file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FileRec {
    pub path: String,
    pub language: String,
    pub size: u64,
    pub mtime_ns: u128,
    pub hash: [u8; 32],
    pub had_errors: bool,
    pub units: Vec<UnitRec>,
    pub imports: Vec<Import>,
    /// Terms of the file-level index (path words twice, defined names once), sorted by term id.
    pub file_terms: Vec<(u32, u32)>,
}

/// One unit of a file, with interned terms and names.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct UnitRec {
    pub kind: UnitKind,
    pub qualname: String,
    pub parent: Option<u32>,
    pub span: Span,
    pub signature: String,
    pub doc: String,
    /// (term id, count), sorted by term id.
    pub terms: Vec<(u32, u32)>,
    /// Name ids of callees, sorted, unique.
    pub calls: Vec<u32>,
    /// Name ids of base classes.
    pub bases: Vec<u32>,
}

/// The persisted payload.
#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Body {
    pub engine_version: String,
    pub parsers: Vec<String>,
    pub terms: Interner,
    pub names: Interner,
    pub files: Vec<FileRec>,
}

/// Where the snapshot lives for an index directory.
pub fn path_in(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

pub(crate) fn load(path: &Path, engine_version: &str, parsers: &[String]) -> Result<Body> {
    let bad = |reason: String| Error::Snapshot {
        path: path.to_path_buf(),
        reason,
    };
    let bytes = fs::read(path).map_err(|e| Error::io("read", path, e))?;
    if bytes.len() < 44 || &bytes[..8] != MAGIC {
        return Err(bad("not a context snapshot".into()));
    }
    let format = u32::from_le_bytes(bytes[8..12].try_into().expect("4 bytes"));
    if format != FORMAT_VERSION {
        return Err(bad(format!("format {format}, expected {FORMAT_VERSION}")));
    }
    let (sum, payload) = (&bytes[12..44], &bytes[44..]);
    if Sha256::digest(payload).as_slice() != sum {
        return Err(bad("checksum mismatch".into()));
    }
    let mut body: Body = bincode::deserialize(payload).map_err(|e| bad(format!("decode: {e}")))?;
    if body.engine_version != engine_version {
        return Err(bad(format!(
            "written by engine {}, this is {engine_version}",
            body.engine_version
        )));
    }
    if body.parsers != parsers {
        return Err(bad(format!(
            "parsers {:?}, now {:?}",
            body.parsers, parsers
        )));
    }
    body.terms.rebuild();
    body.names.rebuild();
    Ok(body)
}

pub(crate) fn save(path: &Path, body: &Body) -> Result<u64> {
    let dir = path.parent().ok_or_else(|| {
        Error::InvalidArgument(format!("snapshot path {} has no parent", path.display()))
    })?;
    fs::create_dir_all(dir).map_err(|e| Error::io("create directory", dir, e))?;
    let payload = bincode::serialize(body).map_err(|e| Error::Snapshot {
        path: path.to_path_buf(),
        reason: format!("encode: {e}"),
    })?;
    let mut bytes = Vec::with_capacity(payload.len() + 44);
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    bytes.extend_from_slice(&Sha256::digest(&payload));
    bytes.extend_from_slice(&payload);
    let tmp = dir.join(format!(".{FILE_NAME}.{}.tmp", std::process::id()));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| Error::io("create", &tmp, e))?;
        f.write_all(&bytes)
            .map_err(|e| Error::io("write", &tmp, e))?;
        f.sync_all().map_err(|e| Error::io("sync", &tmp, e))?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        Error::io("rename", path, e)
    })?;
    Ok(bytes.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Body {
        let mut b = Body {
            engine_version: "1.2.3".into(),
            parsers: vec!["python".into()],
            ..Default::default()
        };
        let t = b.terms.intern("query");
        let n = b.names.intern("update");
        b.files.push(FileRec {
            path: "a.py".into(),
            language: "python".into(),
            size: 3,
            mtime_ns: 7,
            hash: [9; 32],
            had_errors: false,
            units: vec![UnitRec {
                kind: UnitKind::Module,
                qualname: "<module>".into(),
                parent: None,
                span: Span {
                    start_line: 1,
                    end_line: 1,
                    start_byte: 0,
                    end_byte: 3,
                },
                signature: "a.py".into(),
                doc: String::new(),
                terms: vec![(t, 2)],
                calls: vec![n],
                bases: vec![],
            }],
            imports: vec![],
            file_terms: vec![(t, 2)],
        });
        b
    }

    #[test]
    fn round_trip_and_rejections() {
        let d = tempfile::tempdir().unwrap();
        let p = path_in(&d.path().join("index"));
        let size = save(&p, &body()).unwrap();
        assert!(size > 44);
        let parsers = vec!["python".to_string()];
        let b = load(&p, "1.2.3", &parsers).unwrap();
        assert_eq!(b.files.len(), 1);
        assert_eq!(b.terms.get("query"), Some(0));
        assert!(matches!(
            load(&p, "9.9.9", &parsers),
            Err(Error::Snapshot { .. })
        ));
        assert!(matches!(
            load(&p, "1.2.3", &["python".to_string(), "go".to_string()]),
            Err(Error::Snapshot { .. })
        ));
        // Corrupt one payload byte: the checksum catches it.
        let mut bytes = fs::read(&p).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&p, &bytes).unwrap();
        assert!(
            matches!(load(&p, "1.2.3", &parsers), Err(Error::Snapshot { reason, .. }) if reason.contains("checksum"))
        );
        fs::write(&p, b"garbage").unwrap();
        assert!(matches!(
            load(&p, "1.2.3", &parsers),
            Err(Error::Snapshot { .. })
        ));
        // No temporary files are left behind.
        let leftovers: Vec<_> = fs::read_dir(p.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }
}
