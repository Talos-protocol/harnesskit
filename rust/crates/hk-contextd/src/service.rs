//! The operations both front ends (JSON-RPC and MCP) expose, with parameter validation and the
//! freshness policy: before each query the index is refreshed if `refresh_interval` has passed
//! since the last refresh, so answers track the files on disk without a stat walk per call.

use crate::protocol::RpcError;
use hk_context::{
    Direction, EdgeKind, Engine, EngineConfig, LocateOptions, SliceForm, ENGINE_VERSION,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Protocol name and version, returned by `initialize`.
pub const PROTOCOL: &str = "hk-context/1";

/// How the service opens and refreshes its engine.
#[derive(Debug, Clone)]
pub struct Settings {
    /// Workspace root.
    pub root: PathBuf,
    /// Persist the index snapshot.
    pub persist: bool,
    /// Parser threads (None: all cores).
    pub threads: Option<usize>,
    /// Largest file indexed.
    pub max_file_bytes: u64,
    /// Minimum time between automatic refreshes (zero: refresh before every query).
    pub refresh_interval: Duration,
}

impl Settings {
    fn engine_config(&self) -> EngineConfig {
        EngineConfig {
            max_file_bytes: self.max_file_bytes,
            persist: self.persist,
            index_dir: None,
            follow_links: false,
            threads: self.threads,
        }
    }
}

/// An engine plus its freshness bookkeeping.
pub struct Service {
    /// Current settings.
    pub settings: Settings,
    engine: Option<Engine>,
    last_refresh: Option<Instant>,
}

fn params<T: DeserializeOwned>(v: Value) -> Result<T, RpcError> {
    let v = if v.is_null() { json!({}) } else { v };
    serde_json::from_value(v).map_err(|e| RpcError::params(e.to_string()))
}

fn check(cond: bool, msg: &str) -> Result<(), RpcError> {
    if cond {
        Ok(())
    } else {
        Err(RpcError::params(msg))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LocateParams {
    query: String,
    #[serde(default = "d20")]
    max_files: usize,
    #[serde(default = "d30")]
    max_units: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SymbolParams {
    name: String,
    #[serde(default = "d20")]
    limit: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExpandParams {
    #[serde(default)]
    ids: Vec<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    edges: Vec<EdgeKind>,
    #[serde(default)]
    direction: Direction,
    #[serde(default = "d1")]
    hops: u32,
    #[serde(default = "d50")]
    limit: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SliceParams {
    id: String,
    #[serde(default = "body")]
    form: SliceForm,
    #[serde(default)]
    max_tokens: Option<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MapParams {
    query: String,
    #[serde(default = "d1000")]
    budget_tokens: usize,
}

fn d1() -> u32 {
    1
}
fn d20() -> usize {
    20
}
fn d30() -> usize {
    30
}
fn d50() -> usize {
    50
}
fn d1000() -> usize {
    1000
}
fn body() -> SliceForm {
    SliceForm::Body
}

impl Service {
    /// A service that opens its engine on first use.
    pub fn new(settings: Settings) -> Service {
        Service {
            settings,
            engine: None,
            last_refresh: None,
        }
    }

    /// True once the engine has been opened.
    pub fn is_open(&self) -> bool {
        self.engine.is_some()
    }

    /// Drop the engine (after a caught panic its state is not trusted); the next call reopens it.
    pub fn reset(&mut self) {
        self.engine = None;
        self.last_refresh = None;
    }

    /// Open the engine if needed; returns its stats.
    pub fn open(&mut self) -> Result<Value, RpcError> {
        if self.engine.is_none() {
            let e = Engine::open(&self.settings.root, self.settings.engine_config())?;
            self.engine = Some(e);
            self.last_refresh = Some(Instant::now());
        }
        Ok(
            serde_json::to_value(self.engine.as_ref().expect("opened above").stats())
                .expect("stats serialize"),
        )
    }

    /// The engine, opened and refreshed according to the freshness policy.
    fn fresh(&mut self) -> Result<&Engine, RpcError> {
        let due = self
            .last_refresh
            .is_none_or(|t| t.elapsed() >= self.settings.refresh_interval);
        match self.engine.as_mut() {
            None => {
                self.open()?;
            }
            Some(engine) if due => {
                engine.refresh()?;
                self.last_refresh = Some(Instant::now());
            }
            Some(_) => {}
        }
        Ok(self.engine.as_ref().expect("opened above"))
    }

    /// Run one engine operation by name. Unknown names are `None` so front ends can add their own.
    pub fn call(&mut self, method: &str, p: Value) -> Option<Result<Value, RpcError>> {
        Some(match method {
            "refresh" => self.refresh(),
            "stats" => self.stats(),
            "locate" => self.locate(p),
            "symbol" => self.symbol(p),
            "expand" => self.expand(p),
            "slice" => self.slice(p),
            "map" => self.map(p),
            _ => return None,
        })
    }

    fn refresh(&mut self) -> Result<Value, RpcError> {
        if self.engine.is_none() {
            self.open()?;
            return Ok(serde_json::to_value(
                &self.engine.as_ref().expect("opened").stats().last_refresh,
            )
            .expect("serialize"));
        }
        let r = self.engine.as_mut().expect("checked").refresh()?;
        self.last_refresh = Some(Instant::now());
        Ok(serde_json::to_value(r).expect("serialize"))
    }

    fn stats(&mut self) -> Result<Value, RpcError> {
        let e = self.fresh()?;
        Ok(serde_json::to_value(e.stats()).expect("serialize"))
    }

    fn locate(&mut self, p: Value) -> Result<Value, RpcError> {
        let p: LocateParams = params(p)?;
        check(
            p.max_files <= 500 && p.max_units <= 1000,
            "max_files must be at most 500 and max_units at most 1000",
        )?;
        let e = self.fresh()?;
        Ok(serde_json::to_value(e.locate(
            &p.query,
            &LocateOptions {
                max_files: p.max_files,
                max_units: p.max_units,
            },
        ))
        .expect("serialize"))
    }

    fn symbol(&mut self, p: Value) -> Result<Value, RpcError> {
        let p: SymbolParams = params(p)?;
        check(!p.name.trim().is_empty(), "name must not be empty")?;
        check(p.limit <= 500, "limit must be at most 500")?;
        let e = self.fresh()?;
        Ok(
            json!({ "engine_version": ENGINE_VERSION, "index_hash": e.index_hash(), "units": e.symbol(&p.name, p.limit) }),
        )
    }

    fn expand(&mut self, p: Value) -> Result<Value, RpcError> {
        let p: ExpandParams = params(p)?;
        let mut ids = p.ids;
        ids.extend(p.id);
        check(!ids.is_empty(), "give id or ids")?;
        check(ids.len() <= 100, "at most 100 ids")?;
        check(p.limit <= 1000, "limit must be at most 1000")?;
        let e = self.fresh()?;
        let hits = e.expand(&ids, &p.edges, p.direction, p.hops, p.limit)?;
        Ok(json!({ "engine_version": ENGINE_VERSION, "index_hash": e.index_hash(), "hits": hits }))
    }

    fn slice(&mut self, p: Value) -> Result<Value, RpcError> {
        let p: SliceParams = params(p)?;
        check(
            p.max_tokens.is_none_or(|t| t > 0),
            "max_tokens must be positive",
        )?;
        let e = self.fresh()?;
        let r = e.slice(&p.id, p.form, p.max_tokens)?;
        let mut v = serde_json::to_value(r).expect("serialize");
        v["engine_version"] = json!(ENGINE_VERSION);
        v["index_hash"] = json!(e.index_hash());
        Ok(v)
    }

    fn map(&mut self, p: Value) -> Result<Value, RpcError> {
        let p: MapParams = params(p)?;
        check(
            (1..=100_000).contains(&p.budget_tokens),
            "budget_tokens must be between 1 and 100000",
        )?;
        let e = self.fresh()?;
        Ok(serde_json::to_value(e.map(&p.query, p.budget_tokens)).expect("serialize"))
    }
}
