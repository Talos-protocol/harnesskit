//! Durable execution by positional replay (design doc 12 §1). Mirrors ts/src/durable/context.ts.
use crate::jcs::{canonicalize, hash};
use crate::journal::JournalStore;
use crate::SPEC_VERSION;
use serde_json::{json, Value};
use std::future::Future;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub enum RunError {
    /// Simulated process death.
    Crash,
    /// Non-idempotent external effect with no way to check it; a human must confirm.
    UnknownOutcome(String),
    Nondeterminism(String),
    Activity(String),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for RunError {}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Effect {
    Pure,
    Sandbox,
    IdempotentExternal,
    External,
}

impl Effect {
    pub fn as_str(self) -> &'static str {
        match self {
            Effect::Pure => "pure",
            Effect::Sandbox => "sandbox",
            Effect::IdempotentExternal => "idempotent_external",
            Effect::External => "external",
        }
    }
    pub fn parse(s: &str) -> Effect {
        match s {
            "sandbox" => Effect::Sandbox,
            "idempotent_external" => Effect::IdempotentExternal,
            "external" => Effect::External,
            _ => Effect::Pure,
        }
    }
}

pub struct DurableContext {
    pub run_id: String,
    store: Arc<dyn JournalStore>,
    recorded: Vec<Value>,
    cursor: usize,
    next_seq: usize,
    activity_index: usize,
    appends: usize,
    crash_after: Option<usize>,
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl DurableContext {
    pub fn new(store: Arc<dyn JournalStore>, run_id: &str, crash_after: Option<usize>) -> Self {
        let recorded = store.load();
        let n = recorded.len();
        Self { run_id: run_id.into(), store, recorded, cursor: 0, next_seq: n, activity_index: 0, appends: 0, crash_after }
    }

    pub fn replaying(&self) -> bool {
        self.cursor < self.recorded.len()
    }

    pub fn emit(&mut self, type_: &str, data: Value) -> Result<(), RunError> {
        if self.cursor < self.recorded.len() {
            let rec = &self.recorded[self.cursor];
            if rec["type"] != type_ || canonicalize(&rec["data"]) != canonicalize(&data) {
                return Err(RunError::Nondeterminism(format!(
                    "replay mismatch at seq {}: journal has {} {}, code emitted {} {}",
                    rec["seq"], rec["type"], canonicalize(&rec["data"]), type_, canonicalize(&data)
                )));
            }
            self.cursor += 1;
            return Ok(());
        }
        let event = json!({ "v": SPEC_VERSION, "run_id": self.run_id, "seq": self.next_seq, "ts": now(), "type": type_, "data": data });
        self.next_seq += 1;
        self.store.append(&event);
        self.appends += 1;
        if let Some(n) = self.crash_after {
            if self.appends >= n {
                return Err(RunError::Crash);
            }
        }
        Ok(())
    }

    /// Run a side-effecting step exactly once with respect to the journal.
    pub async fn activity<F, Fut, R, RFut>(
        &mut self,
        name: &str,
        input: &Value,
        effect: Effect,
        f: F,
        reconcile: Option<R>,
    ) -> Result<Value, RunError>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<Value, RunError>>,
        R: FnOnce(String) -> RFut,
        RFut: Future<Output = Option<Value>>,
    {
        let key = format!("{}:{}", self.run_id, self.activity_index);
        self.activity_index += 1;
        let started_was_recorded = self.cursor < self.recorded.len();
        self.emit("activity.started", json!({ "name": name, "key": key, "input_hash": hash(input), "effect": effect.as_str() }))?;

        if self.cursor < self.recorded.len() {
            let rec = self.recorded[self.cursor].clone();
            if rec["type"] == "activity.completed" && rec["data"]["key"] == key.as_str() {
                self.cursor += 1;
                return Ok(rec["data"]["result"].clone());
            }
            if rec["type"] == "activity.failed" && rec["data"]["key"] == key.as_str() {
                self.cursor += 1;
                return Err(RunError::Activity(rec["data"]["error"].as_str().unwrap_or_default().into()));
            }
            return Err(RunError::Nondeterminism(format!("expected completion of {key} at seq {}, found {}", rec["seq"], rec["type"])));
        }

        if started_was_recorded && effect == Effect::External {
            match reconcile {
                None => {
                    self.emit("run.suspended", json!({ "reason": "unknown_outcome", "key": key, "name": name }))?;
                    return Err(RunError::UnknownOutcome(key));
                }
                Some(r) => {
                    if let Some(prior) = r(key.clone()).await {
                        self.emit("activity.completed", json!({ "key": key, "result": prior, "reconciled": true }))?;
                        return Ok(prior);
                    }
                }
            }
        }

        match f(key.clone()).await {
            Ok(result) => {
                self.emit("activity.completed", json!({ "key": key, "result": result }))?;
                Ok(result)
            }
            Err(RunError::Crash) => Err(RunError::Crash),
            Err(e) => {
                let msg = match &e {
                    RunError::Activity(m) => m.clone(),
                    other => other.to_string(),
                };
                self.emit("activity.failed", json!({ "key": key, "error": msg }))?;
                Err(e)
            }
        }
    }
}

/// Helper for activities without reconciliation.
pub type NoReconcile = fn(String) -> std::future::Ready<Option<Value>>;
pub const NO_RECONCILE: Option<NoReconcile> = None;
