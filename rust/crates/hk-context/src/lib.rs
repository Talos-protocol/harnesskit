//! HarnessKit context engine.
//!
//! The engine turns a workspace into deterministic, queryable context so an agent spends its
//! steps on judgement instead of search (design doc 20). It parses source files into **units**
//! (module, class, function, method), links them with **edges** (contains, imports, calls,
//! inherits), indexes them lexically (BM25) and by symbol, and ranks them with a code graph
//! (personalized PageRank) fused with lexical search (reciprocal-rank fusion).
//!
//! Properties the rest of HarnessKit relies on:
//! - **Deterministic.** The same file contents and the same query give the same answer, byte for
//!   byte, regardless of thread count, platform or the order files were indexed in. Every answer
//!   carries the engine version and an index hash, so journaled runs can be audited and replayed.
//! - **Incremental.** Files are re-parsed only when their content changes; the index is
//!   persisted as a versioned, checksummed snapshot under `.harness/index/`.
//! - **Language-pluggable.** Languages implement [`parse::LanguageParser`]; everything after
//!   parsing is language-neutral. Python is the first parser.
//!
//! The daemon crate (`hk-contextd`) serves this API over JSON-RPC and MCP.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod engine;
pub mod error;
pub mod graph;
pub mod index;
pub mod model;
pub mod parse;
mod profile;
pub mod query;
pub mod snapshot;
pub mod source;
pub mod text;

pub use engine::{Engine, EngineConfig, RefreshReport, Stats};
pub use error::{Error, Result};
pub use model::{EdgeKind, Span, UnitKind};
pub use query::{
    Direction, ExpandHit, FileHit, LocateOptions, LocateResult, MapResult, SliceForm, SliceResult,
    Sources, UnitHit,
};

/// Engine version, recorded in every answer and in snapshots.
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
