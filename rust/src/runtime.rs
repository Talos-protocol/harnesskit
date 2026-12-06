//! Tools and the runtime loop (design doc 02 §1). Mirrors ts/src/runtime/loop.ts event-for-event.
use crate::durable::{DurableContext, Effect, RunError, NO_RECONCILE};
use crate::jcs::hash;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;
pub const DEFAULT_MAX_RESULT_CHARS: usize = 20_000;

pub trait ModelAdapter {
    fn provider(&self) -> &str;
    fn step<'a>(&'a self, req: &'a Value) -> BoxFut<'a, Result<Value, RunError>>;
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolOutput {
    pub content: String,
    pub is_error: bool,
}

impl ToolOutput {
    pub fn ok(s: impl Into<String>) -> Self {
        Self { content: s.into(), is_error: false }
    }
    pub fn err(s: impl Into<String>) -> Self {
        Self { content: s.into(), is_error: true }
    }
    fn to_value(&self) -> Value {
        json!({ "content": self.content, "is_error": self.is_error })
    }
}

pub type RunFn = Arc<dyn Fn(Value, String) -> BoxFut<'static, Result<ToolOutput, RunError>>>;
pub type ReconcileFn = Arc<dyn Fn(String) -> BoxFut<'static, Option<ToolOutput>>>;

#[derive(Clone)]
pub struct Tool {
    pub spec: Value,
    pub terminal: bool,
    pub run: RunFn,
    pub reconcile: Option<ReconcileFn>,
}

impl Tool {
    pub fn name(&self) -> &str {
        self.spec["name"].as_str().unwrap_or_default()
    }
}

pub fn effect_of(spec: &Value) -> Effect {
    if let Some(e) = spec["effect"].as_str() {
        return Effect::parse(e);
    }
    let a = &spec["annotations"];
    if a["read_only"].as_bool() == Some(true) {
        Effect::Pure
    } else if a["open_world"].as_bool() == Some(true) {
        if a["idempotent"].as_bool() == Some(true) { Effect::IdempotentExternal } else { Effect::External }
    } else {
        Effect::Sandbox
    }
}

/// Truncate by Unicode code points so every language truncates identically.
pub fn truncate_code_points(s: &str, max: usize) -> String {
    let n = s.chars().count();
    if n <= max {
        return s.to_string();
    }
    let head: String = s.chars().take(max).collect();
    format!("{head}\n[truncated: {} more characters]", n - max)
}

pub struct LoopConfig<'a> {
    pub model: String,
    pub adapter: &'a dyn ModelAdapter,
    pub system: String,
    pub messages: Vec<Value>,
    pub tools: Vec<Tool>,
    pub max_steps: usize,
    pub max_output_tokens: u64,
    pub max_tokens: Option<i64>,
    pub effort: Option<String>,
    pub phase: String,
}

pub struct LoopResult {
    pub outcome: String,
    pub messages: Vec<Value>,
    pub final_text: String,
    pub steps: usize,
    pub usage: (i64, i64),
    pub submitted: Option<Value>,
}

impl LoopResult {
    pub fn usage_json(&self) -> Value {
        json!({ "input_tokens": self.usage.0, "output_tokens": self.usage.1 })
    }
}

pub async fn run_loop(ctx: &mut DurableContext, cfg: LoopConfig<'_>) -> Result<LoopResult, RunError> {
    let mut messages = cfg.messages.clone();
    let tools: BTreeMap<String, Tool> = cfg.tools.iter().map(|t| (t.name().to_string(), t.clone())).collect();
    let specs: Vec<Value> = tools.values().map(|t| t.spec.clone()).collect(); // BTreeMap: sorted by name
    let (mut tin, mut tout) = (0i64, 0i64);
    let phase = cfg.phase.clone();
    let mut final_text = String::new();

    macro_rules! done {
        ($outcome:expr, $steps:expr, $sub:expr) => {
            return Ok(LoopResult { outcome: $outcome.into(), messages, final_text, steps: $steps, usage: (tin, tout), submitted: $sub })
        };
    }

    for step in 0..cfg.max_steps {
        ctx.emit("step.started", json!({ "phase": phase, "step": step }))?;
        let mut req = json!({
            "model": cfg.model, "system": cfg.system, "messages": messages, "tools": specs,
            "tool_choice": "auto", "max_output_tokens": cfg.max_output_tokens
        });
        if let Some(e) = &cfg.effort {
            req["reasoning"] = json!({ "effort": e });
        }
        ctx.emit("model.request", json!({ "phase": phase, "step": step, "request_hash": hash(&req) }))?;
        let adapter = cfg.adapter;
        let result = ctx.activity("model.call", &req, Effect::Pure, |_k| async { adapter.step(&req).await }, NO_RECONCILE).await?;
        let msg = result["message"].clone();
        ctx.emit("model.response", json!({ "phase": phase, "step": step, "stop": result["stop"], "usage": result["usage"], "parts": msg["parts"], "model": result["model"] }))?;
        tin += result["usage"]["input_tokens"].as_i64().unwrap_or(0);
        tout += result["usage"]["output_tokens"].as_i64().unwrap_or(0);
        messages.push(msg.clone());
        let parts = msg["parts"].as_array().cloned().unwrap_or_default();
        final_text = parts.iter().filter(|p| p["type"] == "text").filter_map(|p| p["text"].as_str()).collect();

        let stop = result["stop"].as_str().unwrap_or("end_turn").to_string();
        if stop == "refusal" {
            done!("refusal", step + 1, None);
        }
        let calls: Vec<&Value> = parts.iter().filter(|p| p["type"] == "tool_call").collect();
        if calls.is_empty() {
            done!(if stop == "max_tokens" { "max_tokens" } else { "end_turn" }, step + 1, None);
        }

        let mut result_parts = vec![];
        let mut submitted: Option<Value> = None;
        for call in calls {
            let name = call["name"].as_str().unwrap_or_default().to_string();
            ctx.emit("tool.call", json!({ "phase": phase, "step": step, "call_id": call["id"], "name": name, "input": call["input"] }))?;
            let tool = tools.get(&name);
            let out = execute_tool(ctx, tool, call).await?;
            let max = tool.and_then(|t| t.spec["max_result_chars"].as_u64()).map(|m| m as usize).unwrap_or(DEFAULT_MAX_RESULT_CHARS);
            let content = truncate_code_points(&out.content, max);
            ctx.emit("tool.result", json!({ "phase": phase, "step": step, "call_id": call["id"], "is_error": out.is_error, "content": content }))?;
            result_parts.push(json!({ "type": "tool_result", "call_id": call["id"], "content": [{ "type": "text", "text": content }], "is_error": out.is_error }));
            if !out.is_error && submitted.is_none() && tool.map(|t| t.terminal).unwrap_or(false) {
                submitted = Some(json!({ "name": name, "input": call["input"] }));
            }
        }
        messages.push(json!({ "role": "tool", "parts": result_parts }));
        if submitted.is_some() {
            done!("submitted", step + 1, submitted);
        }
        if let Some(limit) = cfg.max_tokens {
            if tin + tout > limit {
                ctx.emit("budget.exceeded", json!({ "phase": phase, "kind": "tokens", "used": tin + tout, "limit": limit }))?;
                done!("budget_exhausted", step + 1, None);
            }
        }
    }
    ctx.emit("budget.exceeded", json!({ "phase": phase, "kind": "steps", "used": cfg.max_steps, "limit": cfg.max_steps }))?;
    done!("budget_exhausted", cfg.max_steps, None)
}

async fn execute_tool(ctx: &mut DurableContext, tool: Option<&Tool>, call: &Value) -> Result<ToolOutput, RunError> {
    let name = call["name"].as_str().unwrap_or_default();
    let Some(tool) = tool else { return Ok(ToolOutput::err(format!("Unknown tool: {name}"))) };
    let input = call["input"].clone();
    let required: Vec<String> = tool.spec["input_schema"]["required"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
    let missing: Vec<String> = required.into_iter().filter(|k| !input.as_object().map(|o| o.contains_key(k)).unwrap_or(false)).collect();
    if !missing.is_empty() {
        return Ok(ToolOutput::err(format!("Invalid input: missing required field(s): {}", missing.join(", "))));
    }
    let run = tool.run.clone();
    let inp = input.clone();
    let f = move |key: String| async move {
        match run(inp, key).await {
            Ok(o) => Ok(o.to_value()),
            Err(RunError::Crash) => Err(RunError::Crash),
            Err(RunError::Activity(m)) => Ok(ToolOutput::err(format!("Error: {m}")).to_value()),
            Err(e) => Err(e),
        }
    };
    let v = match &tool.reconcile {
        Some(rec) => {
            let rec = rec.clone();
            let r = move |key: String| async move { rec(key).await.map(|o| o.to_value()) };
            ctx.activity(&format!("tool:{name}"), &input, effect_of(&tool.spec), f, Some(r)).await?
        }
        None => ctx.activity(&format!("tool:{name}"), &input, effect_of(&tool.spec), f, NO_RECONCILE).await?,
    };
    Ok(ToolOutput { content: v["content"].as_str().unwrap_or_default().to_string(), is_error: v["is_error"].as_bool().unwrap_or(false) })
}
