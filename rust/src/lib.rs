//! HarnessKit: source-owned, model-agnostic agent harness infrastructure (Rust).
pub mod conformance;
pub mod durable;
pub mod jcs;
pub mod journal;
pub mod runtime;

pub const SPEC_VERSION: &str = "harnesskit/0.1";
