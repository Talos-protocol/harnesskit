//! Persistence: a checksummed base snapshot of every item plus an append-only log of
//! operations, under `.harness/memory/`.
//!
//! Every write is a batch of [`Record`]s appended to `memory.log` and flushed to disk before the
//! call returns. When the log outgrows half the base (and a configured minimum), or when an
//! item is forgotten, the store compacts: it writes a new base (`memory.base`, next generation)
//! atomically and starts a new log. Forgetting compacts at once so the forgotten text leaves the
//! disk, not only the index.
//!
//! Memory is the source of truth (unlike the code index, it cannot be rebuilt from anything
//! else), so a base that cannot be read is an error, never a silent reset. A log record that
//! cannot be read stops replay there; before the log is truncated to its valid prefix, the whole
//! file is copied aside as `memory.log.damaged-<generation>-<seq>` for inspection.

use crate::error::{Error, Result};
use crate::model::{Item, Record};
use hk_core::{frame, log};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"HKMEM\0\0\x01";
/// Bump when the payload layout changes meaning.
pub const FORMAT_VERSION: u32 = 1;
/// Base snapshot file name.
pub const BASE_FILE: &str = "memory.base";
/// Log file name.
pub const LOG_FILE: &str = "memory.log";
const COMPACT_RATIO: f64 = 0.5;

/// The base snapshot's payload.
#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Base {
    pub engine_version: String,
    pub generation: u64,
    /// Last sequence number folded into `items`.
    pub seq: u64,
    /// Chain hash after `seq`.
    pub head: String,
    pub items: Vec<Item>,
}

/// What loading found.
#[derive(Debug, Default)]
pub(crate) struct LoadInfo {
    pub replayed: usize,
    pub problem: Option<String>,
}

/// What [`Store::load`] returns: the store, its base, the log records after the base, and what
/// replay found.
pub(crate) type Loaded = (Store, Base, Vec<Record>, LoadInfo);

/// What changed on disk since a store last looked.
pub(crate) enum Tail {
    /// Nothing.
    Same,
    /// Another process appended these records.
    Grew(Vec<Record>),
    /// Another process compacted (or the files were replaced): reload.
    Replaced,
}

/// An open store.
#[derive(Debug)]
pub(crate) struct Store {
    dir: PathBuf,
    log: log::LogWriter,
    generation: u64,
    base_bytes: u64,
}

fn store_err(path: &Path, reason: impl Into<String>) -> Error {
    Error::Store {
        path: path.to_path_buf(),
        reason: reason.into(),
    }
}

impl Store {
    /// Load the base and the records of the matching log. `Ok(None)` when there is no store.
    /// `locked`: the caller holds the directory lock, so a torn tail may be truncated (and copied
    /// aside); otherwise the file is left as it is (another process may be mid-append).
    pub(crate) fn load(dir: &Path, locked: bool) -> Result<Option<Loaded>> {
        let base_path = dir.join(BASE_FILE);
        let bytes = match std::fs::read(&base_path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(Error::io("read", &base_path, e)),
        };
        let payload =
            frame::decode(&bytes, MAGIC, FORMAT_VERSION).map_err(|r| store_err(&base_path, r))?;
        let base: Base = bincode::deserialize(payload)
            .map_err(|e| store_err(&base_path, format!("decode: {e}")))?;
        let log_path = dir.join(LOG_FILE);
        let contents = log::read(&log_path).map_err(|e| store_err(&log_path, e.to_string()))?;
        let mut info = LoadInfo::default();
        let mut records = Vec::new();
        let log = match contents {
            Some(c) if c.generation == base.generation && c.format == FORMAT_VERSION => {
                let mut valid = log::HEADER;
                let mut offset = log::HEADER;
                let mut expected = base.seq + 1;
                for raw in &c.records {
                    offset += 8 + raw.len() as u64;
                    match bincode::deserialize::<Record>(raw) {
                        Ok(r) if r.seq == expected => {
                            expected += 1;
                            records.push(r);
                            valid = offset;
                        }
                        Ok(r) => {
                            info.problem = Some(format!(
                                "log record {} out of sequence (expected {expected})",
                                r.seq
                            ));
                            break;
                        }
                        Err(e) => {
                            info.problem = Some(format!(
                                "unreadable log record after seq {}: {e}",
                                expected - 1
                            ));
                            break;
                        }
                    }
                }
                if c.torn && info.problem.is_none() {
                    info.problem = Some("torn record at the end of the log (dropped)".into());
                }
                if locked && (valid < c.valid_len || c.torn) {
                    let aside = dir.join(format!(
                        "{LOG_FILE}.damaged-{}-{}",
                        base.generation,
                        expected - 1
                    ));
                    std::fs::copy(&log_path, &aside).map_err(|e| Error::io("copy", &aside, e))?;
                }
                info.replayed = records.len();
                if locked {
                    log::LogWriter::open(&log_path, valid)
                        .map_err(|e| Error::io("open", &log_path, e))?
                } else {
                    log::LogWriter::open_at(&log_path, valid)
                        .map_err(|e| Error::io("open", &log_path, e))?
                }
            }
            Some(c) if c.generation > base.generation => {
                return Err(store_err(
                    &log_path,
                    format!(
                        "log generation {} is newer than the base ({})",
                        c.generation, base.generation
                    ),
                ));
            }
            _ => log::LogWriter::create(&log_path, FORMAT_VERSION, base.generation)
                .map_err(|e| Error::io("create", &log_path, e))?,
        };
        let store = Store {
            dir: dir.to_path_buf(),
            log,
            generation: base.generation,
            base_bytes: bytes.len() as u64,
        };
        Ok(Some((store, base, records, info)))
    }

    /// Write `base` as the next generation and start an empty log.
    pub(crate) fn write_base(dir: &Path, base: &mut Base, previous: Option<u64>) -> Result<Store> {
        base.generation = previous.map_or(1, |g| g + 1);
        let payload =
            bincode::serialize(&*base).map_err(|e| store_err(dir, format!("encode: {e}")))?;
        let bytes = frame::encode(MAGIC, FORMAT_VERSION, &payload);
        let path = dir.join(BASE_FILE);
        frame::write_atomic(&path, &bytes).map_err(|e| Error::io("write", &path, e))?;
        let log_path = dir.join(LOG_FILE);
        let log = log::LogWriter::create(&log_path, FORMAT_VERSION, base.generation)
            .map_err(|e| Error::io("create", &log_path, e))?;
        Ok(Store {
            dir: dir.to_path_buf(),
            log,
            generation: base.generation,
            base_bytes: bytes.len() as u64,
        })
    }

    /// Append records in one flushed write.
    pub(crate) fn append(&mut self, records: &[Record]) -> Result<u64> {
        let encoded: Vec<Vec<u8>> = records
            .iter()
            .map(|r| {
                bincode::serialize(r).map_err(|e| store_err(&self.dir, format!("encode: {e}")))
            })
            .collect::<Result<_>>()?;
        let before = self.log.len();
        let path = self.log.path().to_path_buf();
        self.log
            .append(&encoded)
            .map_err(|e| Error::io("append", &path, e))?;
        Ok(self.log.len() - before)
    }

    /// What other processes wrote since this store last read or wrote the log.
    pub(crate) fn tail(&mut self) -> Result<Tail> {
        let path = self.dir.join(LOG_FILE);
        let t = match log::read_from(&path, self.log.len()) {
            Ok(Some(t)) => t,
            _ => return Ok(Tail::Replaced),
        };
        if t.generation != self.generation || t.file_len < self.log.len() {
            return Ok(Tail::Replaced);
        }
        if t.records.is_empty() {
            return Ok(Tail::Same);
        }
        let mut records = Vec::with_capacity(t.records.len());
        for raw in &t.records {
            match bincode::deserialize::<Record>(raw) {
                Ok(r) => records.push(r),
                Err(_) => return Ok(Tail::Replaced),
            }
        }
        self.log
            .adopt(t.end)
            .map_err(|e| Error::io("seek", &path, e))?;
        Ok(Tail::Grew(records))
    }

    pub(crate) fn needs_compaction(&self, min_bytes: u64) -> bool {
        let limit = ((self.base_bytes as f64 * COMPACT_RATIO) as u64).max(min_bytes);
        self.log.len() > limit
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn log_bytes(&self) -> u64 {
        self.log.len()
    }

    pub(crate) fn base_bytes(&self) -> u64 {
        self.base_bytes
    }
}
