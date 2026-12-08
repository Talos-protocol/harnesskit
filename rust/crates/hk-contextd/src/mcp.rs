//! MCP server (stdio transport) for host agents: Claude Code, Codex, Cursor and others.
//!
//! Tools mirror the engine's queries. Each result has a compact text rendering for the model
//! and the full JSON as `structuredContent`. Tool failures (bad arguments, unknown ids) are
//! returned as tool results with `isError: true`, as the MCP specification asks, so the model
//! can correct itself; protocol misuse gets JSON-RPC errors.

use crate::protocol::{code, error_response, result_response, serve, Incoming, RpcError};
use crate::service::{Service, Settings};
use hk_context::ENGINE_VERSION;
use serde_json::{json, Value};
use std::fmt::Write as _;
use std::io::{BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};

/// MCP protocol revisions this server speaks, newest first.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Deterministic code context for this repository. Start with code_locate (describe the problem or task in words; paste identifiers, paths and stack traces as they are) or code_map for a ranked outline within a token budget. Then read only what you need with code_slice (signature, skeleton or body), follow relations with code_expand (callers, callees, imports, subclasses, members) and find definitions with code_symbol. The index refreshes itself as files change.";

fn tools() -> Value {
    let edges = json!({"type": "array", "items": {"type": "string", "enum": ["contains", "imports", "calls", "inherits"]}, "description": "Edge kinds to follow; all when omitted."});
    json!([
        {
            "name": "code_locate",
            "title": "Locate code",
            "description": "Rank the files and units (functions, methods, classes, modules) a description is about: an issue, a task, a question or a stack trace. Combines identifier-aware search, file and name matching and the code graph.",
            "inputSchema": {"type": "object", "properties": {
                "query": {"type": "string", "description": "The issue, task or question, in words; include identifiers, paths and tracebacks verbatim."},
                "max_files": {"type": "integer", "minimum": 1, "maximum": 500, "default": 10},
                "max_units": {"type": "integer", "minimum": 1, "maximum": 1000, "default": 20}
            }, "required": ["query"], "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "code_map",
            "title": "Ranked code map",
            "description": "A ranked outline for a query: files in relevance order, each with its relevant definitions as `line: signature`, cut to a token budget. Use it to see the shape of the relevant code before reading any of it.",
            "inputSchema": {"type": "object", "properties": {
                "query": {"type": "string"},
                "budget_tokens": {"type": "integer", "minimum": 50, "maximum": 100000, "default": 1000}
            }, "required": ["query"], "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "code_symbol",
            "title": "Find a definition",
            "description": "Definitions matching a name: a bare name (`update`), a qualname (`QuerySet.update`), a dotted path (`django.db.models.query.QuerySet`) or a unit id (`path::qualname`).",
            "inputSchema": {"type": "object", "properties": {
                "name": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 20}
            }, "required": ["name"], "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "code_expand",
            "title": "Follow relations",
            "description": "Units related to a unit: with direction `in`, its callers, importers, subclasses and container; with `out`, what it calls, imports, derives from and contains. Calls and bases are matched by name.",
            "inputSchema": {"type": "object", "properties": {
                "id": {"type": "string", "description": "Unit id (`path::qualname`) from another tool."},
                "edges": edges,
                "direction": {"type": "string", "enum": ["in", "out", "both"], "default": "both"},
                "hops": {"type": "integer", "minimum": 1, "maximum": 5, "default": 1},
                "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "default": 30}
            }, "required": ["id"], "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "code_slice",
            "title": "Read a unit",
            "description": "The text of a unit in the smallest useful form: `signature` (signature and doc), `skeleton` (plus everything nested in it), `body` (its source, numbered) or `file` (the whole file, numbered).",
            "inputSchema": {"type": "object", "properties": {
                "id": {"type": "string"},
                "form": {"type": "string", "enum": ["name", "signature", "skeleton", "body", "file"], "default": "body"},
                "max_tokens": {"type": "integer", "minimum": 1}
            }, "required": ["id"], "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        },
        {
            "name": "code_index_status",
            "title": "Index status",
            "description": "Size of the index (files, units, edges), its content hash and the last refresh.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "idempotentHint": true, "openWorldHint": false}
        }
    ])
}

/// Serve MCP until end of input.
pub fn run(
    settings: Settings,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> std::io::Result<()> {
    let mut service = Service::new(settings);
    serve(input, output, |m| (handle(&mut service, m), false))
}

fn handle(service: &mut Service, m: Incoming) -> Option<Value> {
    let Incoming { id, method, params } = m;
    // Notifications (initialized, cancelled, progress) need no answer.
    let id = id?;
    let result = match method.as_str() {
        "initialize" => {
            let asked = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            let version = if PROTOCOL_VERSIONS.contains(&asked) {
                asked
            } else {
                PROTOCOL_VERSIONS[0]
            };
            Ok(json!({
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "hk-contextd", "title": "HarnessKit context engine", "version": ENGINE_VERSION},
                "instructions": INSTRUCTIONS
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => call_tool(service, params),
        "resources/list" => Ok(json!({ "resources": [] })),
        "prompts/list" => Ok(json!({ "prompts": [] })),
        _ => Err(RpcError::new(
            code::METHOD_NOT_FOUND,
            format!("unknown method {method}"),
        )),
    };
    Some(match result {
        Ok(v) => result_response(id, v),
        Err(e) => error_response(id, &e),
    })
}

fn tool_error(message: String) -> Value {
    json!({ "content": [{"type": "text", "text": message}], "isError": true })
}

fn call_tool(service: &mut Service, params: Value) -> Result<Value, RpcError> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::params("tools/call needs a tool name"))?
        .to_string();
    let mut args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !args.is_object() {
        return Err(RpcError::params("arguments must be an object"));
    }
    let (method, render): (&str, fn(&Value) -> String) = match name.as_str() {
        "code_locate" => {
            for (k, d) in [("max_files", 10), ("max_units", 20)] {
                if args.get(k).is_none() {
                    args[k] = json!(d);
                }
            }
            ("locate", render_locate)
        }
        "code_map" => ("map", |v| v["text"].as_str().unwrap_or("").to_string()),
        "code_symbol" => ("symbol", render_symbol),
        "code_expand" => {
            if args.get("limit").is_none() {
                args["limit"] = json!(30);
            }
            ("expand", render_expand)
        }
        "code_slice" => ("slice", render_slice),
        "code_index_status" => ("stats", render_stats),
        _ => return Err(RpcError::params(format!("unknown tool {name}"))),
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        service.call(method, args).expect("known method")
    }));
    let result = match outcome {
        Ok(r) => r,
        Err(_) => {
            service.reset();
            return Ok(tool_error(format!(
                "internal error in {name}; the index will be reopened on the next call"
            )));
        }
    };
    Ok(match result {
        Ok(v) => {
            json!({ "content": [{"type": "text", "text": render(&v)}], "structuredContent": v, "isError": false })
        }
        Err(e) => tool_error(e.message),
    })
}

fn unit_line(u: &Value) -> String {
    format!(
        "{}:{}  {} {}  [{}]",
        u["path"].as_str().unwrap_or(""),
        u["start_line"],
        u["kind"].as_str().unwrap_or(""),
        u["signature"].as_str().unwrap_or(""),
        u["id"].as_str().unwrap_or("")
    )
}

fn render_locate(v: &Value) -> String {
    let mut s = String::from("Files:\n");
    for (i, f) in v["files"].as_array().into_iter().flatten().enumerate() {
        let _ = writeln!(
            s,
            "{:>3}. {}{}",
            i + 1,
            f["path"].as_str().unwrap_or(""),
            if f["is_test"].as_bool() == Some(true) {
                "  (test)"
            } else {
                ""
            }
        );
    }
    s.push_str("Units:\n");
    for (i, u) in v["units"].as_array().into_iter().flatten().enumerate() {
        let _ = writeln!(s, "{:>3}. {}", i + 1, unit_line(u));
    }
    s
}

fn render_symbol(v: &Value) -> String {
    let units = v["units"].as_array().cloned().unwrap_or_default();
    if units.is_empty() {
        return "No definition found.".into();
    }
    units
        .iter()
        .map(|u| format!("{}\n", unit_line(u)))
        .collect()
}

fn render_expand(v: &Value) -> String {
    let hits = v["hits"].as_array().cloned().unwrap_or_default();
    if hits.is_empty() {
        return "No related units.".into();
    }
    hits.iter()
        .map(|h| {
            format!(
                "{} {} ({} hop{}) {}\n",
                h["edge"].as_str().unwrap_or(""),
                h["direction"].as_str().unwrap_or(""),
                h["hops"],
                if h["hops"] == 1 { "" } else { "s" },
                unit_line(&h["unit"])
            )
        })
        .collect()
}

fn render_slice(v: &Value) -> String {
    let text = v["text"].as_str().unwrap_or("");
    let form = v["form"].as_str().unwrap_or("");
    let mut s = String::new();
    if form == "body" || form == "file" {
        let start = v["start_line"].as_u64().unwrap_or(1);
        let _ = writeln!(
            s,
            "{}:{}-{}",
            v["path"].as_str().unwrap_or(""),
            start,
            v["end_line"]
        );
        for (i, line) in text.lines().enumerate() {
            let _ = writeln!(s, "{:>6}  {}", start + i as u64, line);
        }
    } else {
        s.push_str(text);
        s.push('\n');
    }
    if v["truncated"].as_bool() == Some(true) {
        s.push_str("[truncated to max_tokens]\n");
    }
    if v["stale"].as_bool() == Some(true) {
        s.push_str("[the file changed since it was indexed; line numbers may be off]\n");
    }
    s
}

fn render_stats(v: &Value) -> String {
    format!(
        "{} files indexed; units {}; edges {}; index {}",
        v["files"],
        v["units"],
        v["edges"],
        v["index_hash"].as_str().unwrap_or("")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    fn session(root: &std::path::Path, lines: &[Value]) -> Vec<Value> {
        let input: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let mut out = Vec::new();
        let s = Settings {
            root: root.to_path_buf(),
            persist: false,
            threads: Some(1),
            max_file_bytes: 1 << 20,
            refresh_interval: Duration::from_secs(60),
        };
        run(s, &mut input.as_bytes(), &mut out).unwrap();
        String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn handshake_list_and_calls() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("pay.py"), "class Order:\n    def total(self):\n        return 1\n\ndef refund(o):\n    return o.total()\n").unwrap();
        let call = |id: u64, name: &str, args: Value| json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}});
        let out = session(
            d.path(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}}),
                json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
                call(3, "code_locate", json!({"query": "refund total"})),
                call(4, "code_slice", json!({"id": "pay.py::refund"})),
                call(
                    5,
                    "code_expand",
                    json!({"id": "pay.py::Order.total", "direction": "in", "edges": ["calls"]}),
                ),
                call(6, "code_slice", json!({"id": "pay.py::missing"})),
                call(7, "code_nope", json!({})),
                json!({"jsonrpc": "2.0", "id": 8, "method": "ping"}),
                call(
                    9,
                    "code_map",
                    json!({"query": "order total", "budget_tokens": 100}),
                ),
                call(10, "code_index_status", json!({})),
            ],
        );
        assert_eq!(out.len(), 10, "the initialized notification gets no reply");
        assert_eq!(out[0]["result"]["protocolVersion"], "2025-03-26");
        let names: Vec<&str> = out[1]["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "code_locate",
                "code_map",
                "code_symbol",
                "code_expand",
                "code_slice",
                "code_index_status"
            ]
        );
        assert_eq!(out[2]["result"]["isError"], false);
        assert!(out[2]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("pay.py::refund"));
        assert!(out[3]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("     5  def refund(o):"));
        assert!(out[4]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("calls in"));
        assert_eq!(out[5]["result"]["isError"], true);
        assert_eq!(out[6]["error"]["code"], code::INVALID_PARAMS);
        assert_eq!(out[7]["result"], json!({}));
        assert!(out[8]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("pay.py\n"));
        assert!(out[9]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("1 files indexed"));
    }

    #[test]
    fn unknown_protocol_version_falls_back_to_latest() {
        let d = tempfile::tempdir().unwrap();
        let out = session(
            d.path(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}}),
            ],
        );
        assert_eq!(out[0]["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
    }
}
