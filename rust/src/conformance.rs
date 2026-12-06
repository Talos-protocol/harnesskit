//! Conformance runner (mirrors ts/src/conformance/runner.ts).
use crate::durable::{DurableContext, RunError};
use crate::jcs::canonicalize;
use crate::journal::{FileJournalStore, JournalStore};
use crate::runtime::{run_loop, BoxFut, LoopConfig, ModelAdapter, Tool, ToolOutput};
use serde_json::{json, Map, Value};
use std::cell::Cell;
use std::fs;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;

pub const RUN_ID: &str = "conformance";

pub fn conformance_dir() -> PathBuf {
    std::env::var("HARNESSKIT_CONFORMANCE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../conformance"))
}

/// Reply = script[number of assistant messages in the request]. Resume-safe.
pub struct ConversationScriptAdapter {
    pub script: Vec<Value>,
}

impl ModelAdapter for ConversationScriptAdapter {
    fn provider(&self) -> &str {
        "scripted"
    }
    fn step<'a>(&'a self, req: &'a Value) -> BoxFut<'a, Result<Value, RunError>> {
        Box::pin(async move {
            let n = req["messages"].as_array().map(|m| m.iter().filter(|x| x["role"] == "assistant").count()).unwrap_or(0);
            self.script.get(n).cloned().ok_or_else(|| RunError::Activity(format!("script exhausted at assistant turn {n}")))
        })
    }
}

#[derive(Clone)]
struct ExternalStore(PathBuf);

impl ExternalStore {
    fn read(&self) -> Map<String, Value> {
        fs::read_to_string(&self.0).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }
    fn write(&self, key: &str, value: &str) {
        let mut m = self.read();
        m.insert(key.into(), Value::String(value.into()));
        fs::write(&self.0, serde_json::to_string(&m).unwrap()).unwrap();
    }
}

pub fn load_tool_specs() -> Vec<Value> {
    serde_json::from_str(&fs::read_to_string(conformance_dir().join("tools.json")).unwrap()).unwrap()
}

fn fake_tools(names: &[String], store: ExternalStore, crash_in_tool: Option<String>) -> Vec<Tool> {
    let specs = load_tool_specs();
    let crashed = Rc::new(Cell::new(false));
    let should_crash = move |name: &str, crashed: &Rc<Cell<bool>>| -> bool {
        if crash_in_tool.as_deref() == Some(name) && !crashed.get() {
            crashed.set(true);
            return true;
        }
        false
    };
    let should_crash = Rc::new(should_crash);
    names
        .iter()
        .map(|n| {
            let spec = specs.iter().find(|s| s["name"] == n.as_str()).unwrap_or_else(|| panic!("unknown tool {n}")).clone();
            let store = store.clone();
            let crashed = crashed.clone();
            let sc = should_crash.clone();
            let (run, terminal, reconcile): (crate::runtime::RunFn, bool, Option<crate::runtime::ReconcileFn>) = match n.as_str() {
                "add" => (Arc::new(|i: Value, _k| Box::pin(async move { Ok(ToolOutput::ok((i["a"].as_i64().unwrap() + i["b"].as_i64().unwrap()).to_string())) })), false, None),
                "echo" => (Arc::new(|i: Value, _k| Box::pin(async move { Ok(ToolOutput::ok(i["text"].as_str().unwrap_or_default())) })), false, None),
                "fail" => (Arc::new(|_i: Value, _k| Box::pin(async move { Ok(ToolOutput::err("boom")) })), false, None),
                "submit" => (Arc::new(|_i: Value, _k| Box::pin(async move { Ok(ToolOutput::ok("submitted")) })), true, None),
                "post_comment" => {
                    let s1 = store.clone();
                    let s2 = store.clone();
                    (
                        Arc::new(move |i: Value, k: String| {
                            let s = s1.clone();
                            let crash = sc("post_comment", &crashed);
                            Box::pin(async move {
                                s.write(&k, i["body"].as_str().unwrap_or_default());
                                if crash {
                                    return Err(RunError::Crash);
                                }
                                Ok(ToolOutput::ok(format!("posted {k}")))
                            })
                        }),
                        false,
                        Some(Arc::new(move |k: String| {
                            let s = s2.clone();
                            Box::pin(async move { s.read().contains_key(&k).then(|| ToolOutput::ok(format!("posted {k}"))) })
                        })),
                    )
                }
                "page_oncall" => (
                    Arc::new(move |i: Value, _k| {
                        let crash = sc("page_oncall", &crashed);
                        Box::pin(async move {
                            if crash {
                                return Err(RunError::Crash);
                            }
                            Ok(ToolOutput::ok(format!("paged {}", i["who"].as_str().unwrap_or_default())))
                        })
                    }),
                    false,
                    None,
                ),
                other => panic!("unknown conformance tool {other}"),
            };
            Tool { spec, terminal, run, reconcile }
        })
        .collect()
}

pub async fn run_case(case: &Value, journal: &str, crash_after: Option<usize>, crash_in_tool: Option<String>) -> i32 {
    let store: Arc<dyn JournalStore> = Arc::new(FileJournalStore::new(journal));
    let mut ctx = DurableContext::new(store, RUN_ID, crash_after);
    let external = ExternalStore(PathBuf::from(format!("{journal}.external.json")));
    let names: Vec<String> = case["tools"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_string()).collect();
    let adapter = ConversationScriptAdapter { script: case["script"].as_array().unwrap().clone() };
    let res: Result<(), RunError> = async {
        ctx.emit("run.started", json!({ "name": case["name"], "model": case["model"], "budgets": { "max_steps": case["max_steps"] } }))?;
        let r = run_loop(
            &mut ctx,
            LoopConfig {
                model: case["model"].as_str().unwrap().into(),
                adapter: &adapter,
                system: case["system"].as_str().unwrap().into(),
                messages: vec![json!({ "role": "user", "parts": [{ "type": "text", "text": case["user"] }] })],
                tools: fake_tools(&names, external, crash_in_tool),
                max_steps: case["max_steps"].as_u64().unwrap() as usize,
                max_output_tokens: case["max_output_tokens"].as_u64().unwrap(),
                max_tokens: None,
                effort: None,
                phase: "main".into(),
            },
        )
        .await?;
        let mut finished = json!({ "outcome": r.outcome, "steps": r.steps, "usage": r.usage_json() });
        if let Some(s) = r.submitted {
            finished["submitted"] = s;
        }
        ctx.emit("run.finished", finished)
    }
    .await;
    match res {
        Ok(()) => 0,
        Err(RunError::Crash) => 75,
        Err(RunError::UnknownOutcome(_)) => 76,
        Err(e) => panic!("conformance run failed: {e}"),
    }
}

pub fn normalize(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|e| {
            let mut data = e["data"].clone();
            if let Some(o) = data.as_object_mut() {
                o.remove("reconciled");
            }
            canonicalize(&json!({ "seq": e["seq"], "type": e["type"], "data": data }))
        })
        .collect()
}

pub fn load_case(path: &std::path::Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}
