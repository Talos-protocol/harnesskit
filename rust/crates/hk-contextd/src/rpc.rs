//! The harness-facing JSON-RPC server (protocol `hk-context/1`).
//!
//! Lifecycle: `initialize` (optional overrides) opens the engine and returns its stats; then any
//! of `locate`, `symbol`, `expand`, `slice`, `map`, `refresh`, `stats`; `shutdown` answers and
//! ends the session. End of input also ends it. Calls before `initialize` are rejected so a
//! client never queries an index it did not configure.

use crate::protocol::{code, error_response, result_response, serve, Incoming, RpcError};
use crate::service::{Service, Settings, PROTOCOL};
use hk_context::ENGINE_VERSION;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::time::Duration;

/// Methods answered by [`Service::call`].
const SERVICE_METHODS: &[&str] = &[
    "refresh", "stats", "locate", "symbol", "expand", "slice", "map",
];

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct InitParams {
    root: Option<PathBuf>,
    persist: Option<bool>,
    threads: Option<usize>,
    max_file_bytes: Option<u64>,
    refresh_interval_ms: Option<u64>,
    /// Client name and version, for logs.
    #[allow(dead_code)]
    client: Option<Value>,
}

/// Serve until `shutdown` or end of input.
pub fn run(
    settings: Settings,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> std::io::Result<()> {
    let mut service = Service::new(settings);
    serve(input, output, |m| handle(&mut service, m))
}

fn handle(service: &mut Service, m: Incoming) -> (Option<Value>, bool) {
    let Incoming { id, method, params } = m;
    let is_shutdown = method == "shutdown";
    let outcome = catch_unwind(AssertUnwindSafe(|| dispatch(service, &method, params)));
    let result = match outcome {
        Ok(r) => r,
        Err(panic) => {
            service.reset();
            let msg = panic
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".into());
            eprintln!("hk-contextd: internal error in {method}: {msg}");
            Err(RpcError::new(code::INTERNAL_ERROR, format!("internal error in {method}: {msg}; the index will be reopened on the next call")))
        }
    };
    let Some(id) = id else { return (None, false) };
    let reply = match result {
        Ok(v) => result_response(id, v),
        Err(e) => error_response(id, &e),
    };
    (Some(reply), is_shutdown)
}

fn dispatch(service: &mut Service, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        "initialize" => initialize(service, params),
        "shutdown" => Ok(Value::Null),
        _ if !SERVICE_METHODS.contains(&method) => Err(RpcError::new(
            code::METHOD_NOT_FOUND,
            format!("unknown method {method}"),
        )),
        _ if !service.is_open() => Err(RpcError::new(
            code::NOT_INITIALIZED,
            "call initialize first",
        )),
        _ => service.call(method, params).unwrap_or_else(|| {
            Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("unknown method {method}"),
            ))
        }),
    }
}

fn initialize(service: &mut Service, params: Value) -> Result<Value, RpcError> {
    let p: InitParams = if params.is_null() {
        InitParams::default()
    } else {
        serde_json::from_value(params).map_err(|e| RpcError::params(e.to_string()))?
    };
    if service.is_open() {
        if let Some(root) = &p.root {
            let same = root.canonicalize().ok() == service.settings.root.canonicalize().ok();
            if !same {
                return Err(RpcError::params(format!(
                    "already initialized for {}; start another daemon for {}",
                    service.settings.root.display(),
                    root.display()
                )));
            }
        }
    } else {
        let s = &mut service.settings;
        if let Some(r) = p.root {
            s.root = r;
        }
        if let Some(v) = p.persist {
            s.persist = v;
        }
        if let Some(t) = p.threads {
            if t == 0 || t > 256 {
                return Err(RpcError::params("threads must be between 1 and 256"));
            }
            s.threads = Some(t);
        }
        if let Some(b) = p.max_file_bytes {
            if b == 0 {
                return Err(RpcError::params("max_file_bytes must be positive"));
            }
            s.max_file_bytes = b;
        }
        if let Some(ms) = p.refresh_interval_ms {
            s.refresh_interval = Duration::from_millis(ms);
        }
    }
    let stats = service.open()?;
    Ok(json!({ "protocol": PROTOCOL, "engine_version": ENGINE_VERSION, "stats": stats }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn settings(root: &std::path::Path) -> Settings {
        Settings {
            root: root.to_path_buf(),
            persist: false,
            threads: Some(2),
            max_file_bytes: 1 << 20,
            refresh_interval: Duration::ZERO,
        }
    }

    fn session(root: &std::path::Path, lines: &[Value]) -> Vec<Value> {
        let input: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let mut out = Vec::new();
        run(settings(root), &mut input.as_bytes(), &mut out).unwrap();
        String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn req(id: u64, method: &str, params: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
    }

    #[test]
    fn full_session() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("pay.py"), "def refund(order):\n    return total(order)\n\ndef total(order):\n    return sum(order)\n").unwrap();
        let out = session(
            d.path(),
            &[
                req(1, "locate", json!({"query": "x"})),
                req(2, "initialize", json!({"client": {"name": "test"}})),
                req(3, "locate", json!({"query": "refund total"})),
                req(4, "symbol", json!({"name": "total"})),
                req(
                    5,
                    "expand",
                    json!({"id": "pay.py::total", "edges": ["calls"], "direction": "in"}),
                ),
                req(
                    6,
                    "slice",
                    json!({"id": "pay.py::refund", "form": "signature"}),
                ),
                req(7, "map", json!({"query": "refund", "budget_tokens": 50})),
                req(8, "slice", json!({"id": "pay.py::nope"})),
                req(9, "locate", json!({"query": "x", "bogus": 1})),
                req(10, "nope", json!({})),
                req(11, "stats", Value::Null),
                req(12, "shutdown", Value::Null),
                req(13, "stats", Value::Null),
            ],
        );
        assert_eq!(out.len(), 12, "nothing is read after shutdown");
        assert_eq!(out[0]["error"]["code"], code::NOT_INITIALIZED);
        assert_eq!(out[1]["result"]["protocol"], PROTOCOL);
        assert_eq!(out[1]["result"]["stats"]["files"], 1);
        assert_eq!(out[2]["result"]["units"][0]["id"], "pay.py::refund");
        assert_eq!(out[3]["result"]["units"][0]["id"], "pay.py::total");
        assert_eq!(out[4]["result"]["hits"][0]["unit"]["id"], "pay.py::refund");
        assert_eq!(out[5]["result"]["text"], "def refund(order)");
        assert!(out[6]["result"]["text"]
            .as_str()
            .unwrap()
            .starts_with("pay.py\n"));
        assert_eq!(out[7]["error"]["code"], code::UNKNOWN_UNIT);
        assert_eq!(out[8]["error"]["code"], code::INVALID_PARAMS);
        assert_eq!(out[9]["error"]["code"], code::METHOD_NOT_FOUND);
        assert_eq!(out[10]["result"]["files"], 1);
        assert_eq!(out[11]["result"], Value::Null);
        for (i, o) in out.iter().enumerate() {
            let ok = o["result"].is_null()
                || o["result"]["index_hash"].is_string()
                || o["result"]["stats"].is_object()
                || o["result"]["files"].is_number();
            assert!(
                o.get("error").is_some() || ok || i == 11,
                "response {i} lacks the index hash: {o}"
            );
        }
    }

    #[test]
    fn auto_refresh_sees_new_files() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("a.py"), "def alpha():\n    pass\n").unwrap();
        let mut service = Service::new(settings(d.path()));
        service.open().unwrap();
        fs::write(d.path().join("b.py"), "def beta():\n    pass\n").unwrap();
        let r = service
            .call("symbol", json!({"name": "beta"}))
            .unwrap()
            .unwrap();
        assert_eq!(r["units"][0]["id"], "b.py::beta");
    }

    #[test]
    fn initialize_validates_and_pins_root() {
        let d = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let out = session(
            d.path(),
            &[
                req(1, "initialize", json!({"threads": 0})),
                req(2, "initialize", json!({})),
                req(3, "initialize", json!({"root": other.path()})),
                req(4, "initialize", json!({"root": d.path()})),
            ],
        );
        assert_eq!(out[0]["error"]["code"], code::INVALID_PARAMS);
        assert!(out[1]["result"].is_object());
        assert_eq!(out[2]["error"]["code"], code::INVALID_PARAMS);
        assert!(out[3]["result"].is_object());
        let missing = session(
            &d.path().join("missing"),
            &[req(1, "initialize", Value::Null)],
        );
        assert_eq!(missing[0]["error"]["code"], code::INVALID_PARAMS);
    }
}
