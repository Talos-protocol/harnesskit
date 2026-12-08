//! Process-level tests: the real `hk-contextd` binary over stdio and on the command line.

use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_hk-contextd");

fn workspace() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    fs::create_dir_all(d.path().join("app")).unwrap();
    fs::write(d.path().join("app/__init__.py"), "").unwrap();
    fs::write(
        d.path().join("app/billing.py"),
        "class Invoice:\n    def total(self):\n        return sum(self.lines)\n\n\ndef send_invoice(inv):\n    return inv.total()\n",
    )
    .unwrap();
    d
}

/// Send requests one at a time over a live process and collect the responses.
fn converse(root: &Path, mode: &str, requests: &[Value]) -> Vec<Value> {
    let mut child = Command::new(BIN)
        .args([
            mode,
            "--root",
            root.to_str().unwrap(),
            "--no-persist",
            "--refresh-interval-ms",
            "0",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut replies = Vec::new();
    for r in requests {
        writeln!(stdin, "{r}").unwrap();
        stdin.flush().unwrap();
        if r.get("id").is_some() {
            let mut line = String::new();
            stdout.read_line(&mut line).unwrap();
            replies.push(serde_json::from_str(&line).unwrap());
        }
    }
    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success(), "daemon exited with {status}");
    replies
}

#[test]
fn json_rpc_session_over_stdio() {
    let d = workspace();
    let r =
        |id: u64, m: &str, p: Value| json!({"jsonrpc": "2.0", "id": id, "method": m, "params": p});
    let out = converse(
        d.path(),
        "serve",
        &[
            r(1, "initialize", json!({})),
            r(
                2,
                "locate",
                json!({"query": "invoice total is wrong when sending"}),
            ),
            r(
                3,
                "expand",
                json!({"id": "app/billing.py::Invoice.total", "direction": "in", "edges": ["calls"]}),
            ),
            r(4, "shutdown", Value::Null),
        ],
    );
    assert_eq!(out[0]["result"]["protocol"], "hk-context/1");
    assert_eq!(out[1]["result"]["files"][0]["path"], "app/billing.py");
    assert_eq!(
        out[2]["result"]["hits"][0]["unit"]["qualname"],
        "send_invoice"
    );
    assert!(out[3]["result"].is_null());
}

#[test]
fn edits_between_requests_are_seen() {
    let d = workspace();
    let mut child = Command::new(BIN)
        .args([
            "serve",
            "--root",
            d.path().to_str().unwrap(),
            "--no-persist",
            "--refresh-interval-ms",
            "0",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut ask = |v: Value| -> Value {
        writeln!(stdin, "{v}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    ask(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}));
    let before =
        ask(json!({"jsonrpc": "2.0", "id": 2, "method": "symbol", "params": {"name": "refund"}}));
    assert_eq!(before["result"]["units"].as_array().unwrap().len(), 0);
    fs::write(
        d.path().join("app/refunds.py"),
        "def refund(inv):\n    return -inv.total()\n",
    )
    .unwrap();
    let after =
        ask(json!({"jsonrpc": "2.0", "id": 3, "method": "symbol", "params": {"name": "refund"}}));
    assert_eq!(after["result"]["units"][0]["id"], "app/refunds.py::refund");
    assert_ne!(
        before["result"]["index_hash"],
        after["result"]["index_hash"]
    );
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn mcp_session_over_stdio() {
    let d = workspace();
    let out = converse(
        d.path(),
        "mcp",
        &[
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}}),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "code_symbol", "arguments": {"name": "Invoice.total"}}}),
        ],
    );
    assert_eq!(out[0]["result"]["serverInfo"]["name"], "hk-contextd");
    assert_eq!(out[1]["result"]["isError"], false);
    assert!(out[1]["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("app/billing.py::Invoice.total"));
}

#[test]
fn command_line() {
    let d = workspace();
    let root = d.path().to_str().unwrap();
    let run = |args: &[&str]| {
        let o = Command::new(BIN)
            .args(args)
            .args(["--root", root])
            .output()
            .unwrap();
        (
            o.status.success(),
            String::from_utf8(o.stdout).unwrap(),
            String::from_utf8(o.stderr).unwrap(),
        )
    };
    let (ok, out, _) = run(&["index"]);
    assert!(ok);
    let stats: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(stats["files"], 2);
    assert!(d.path().join(".harness/index/context-v1.bin").exists());
    let (ok, out, _) = run(&["index"]);
    assert!(ok);
    let again: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(again["last_refresh"]["from_snapshot"], true);
    assert_eq!(again["index_hash"], stats["index_hash"]);

    let (ok, out, _) = run(&["locate", "--query", "send invoice"]);
    assert!(ok);
    let loc: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(loc["units"][0]["qualname"], "send_invoice");
    let (ok, out, _) = run(&["map", "--query", "invoice", "--budget-tokens", "200"]);
    assert!(ok && out.starts_with("app/billing.py\n"));
    let (ok, out, _) = run(&["slice", "app/billing.py::Invoice", "--form", "skeleton"]);
    assert!(ok);
    assert_eq!(out, "1: class Invoice\n    2: def total(self)\n");
    let (ok, _, err) = run(&["slice", "app/billing.py::Nope"]);
    assert!(!ok && err.contains("unknown unit id"));
    let (ok, _, err) = run(&["locate"]);
    assert!(!ok && err.contains("--query"));
}
