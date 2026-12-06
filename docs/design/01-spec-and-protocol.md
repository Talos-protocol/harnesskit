# 01 — Spec & Protocol

Status: **Draft** · Owns: `spec/` · Consumers: every language's `core` package, the eval runner, the CLI

The spec is the single source of truth shared by TypeScript, Python and Rust. It is written as **JSON Schema (draft 2020-12)** plus prose protocol documents. Language types are generated from it (see 07). If an implementation and the spec disagree, the spec wins and the implementation fails conformance.

```
spec/
├── VERSION                       # harnesskit/0.1
├── messages.schema.json          # Message, Part, StepRequest, StepResult, Usage
├── tools.schema.json             # ToolSpec, ToolAnnotations, ToolResult
├── events.schema.json            # trajectory event envelope + all event types
├── capabilities.schema.json      # ModelCapabilities
├── config.schema.json            # harness.config (language-neutral form)
├── protocol.md                   # harness process protocol (stdio JSONL)
└── canonical-json.md             # RFC 8785 canonicalisation + hashing rules
```

---

## 1. Messages

```text
Message   { role: "system" | "user" | "assistant" | "tool", parts: Part[], meta?: MessageMeta }

Part =
  | Text       { type: "text", text: string }
  | Image      { type: "image", source: { kind: "url" | "base64" | "file_ref", ... }, media_type }
  | Document   { type: "document", source: {...}, media_type, title? }
  | ToolCall   { type: "tool_call", id: string, name: string, input: JSON }
  | ToolResult { type: "tool_result", call_id: string, content: Part[], is_error: bool }
  | Reasoning  { type: "reasoning", summary?: string, opaque?: Opaque }
  | Opaque     { type: "opaque", provider: string, model: string, payload: JSON }

MessageMeta { segment: int, origin: "user" | "harness" | "model" | "tool", untrusted?: bool }
```

**Rules**

| Rule | Why |
|---|---|
| `ToolResult` parts live in `role: "tool"` messages in the normalized form. Adapters map them to each provider's shape (e.g. user-role tool results). | One canonical shape across providers. |
| `Reasoning.opaque` and `Opaque` parts are **returned to the same provider/model byte-for-byte** and never edited, reordered or merged by the runtime. | Providers bind reasoning state (thinking blocks, reasoning items, thought signatures) to the original conversation. Editing them silently degrades or breaks later turns. |
| An adapter that receives an `Opaque` part for a different provider or model drops it, and emits `adapter.dropped_part`. | Safe model switching; the drop is visible in the trajectory. |
| `meta.untrusted = true` marks content from tools, web pages, files or other agents. | Lets security policies and prompts treat injected instructions as data. |
| `meta.segment` increments on every context reset. Earlier segments are never re-sent. | Append-only history (ADR-003). |

## 2. Step request and result

```text
StepRequest {
  model:            ModelRef                 # "anthropic:claude-opus-5-5"
  system:           SystemBlock[]            # stable, cache-friendly prefix first
  messages:         Message[]
  tools:            ToolSpec[]               # deterministic order (sorted by name)
  tool_choice:      "auto" | "none"          # forcing a specific tool is NOT in the core (see 03 §3)
  output_format?:   JSONSchema               # structured output, when capability allows
  reasoning?:       { effort: "low" | "medium" | "high" | "max" }
  max_output_tokens: int
  cache?:           { mode: "auto" | "off" }
  provider_options?: { [provider: string]: JSON }   # typed per adapter, opaque to the core
}

StepResult {
  message:    Message                        # role "assistant"
  stop:       "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause" | "stop_sequence"
  refusal?:   { category?: string, explanation?: string }
  usage:      Usage
  model:      ModelRef                       # the model that actually answered (fallbacks)
  latency_ms: int
}

Usage { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens?, cost_usd? }
```

`ModelRef` is `"<provider>:<model-id>"`, with model IDs exactly as the provider publishes them.

## 3. Tools

```text
ToolSpec {
  name:          string           # ^[a-z][a-z0-9_]{0,63}$, namespaced: "fs_read", "github_issues_search"
  description:   string           # written for the model; includes when NOT to use the tool
  input_schema:  JSONSchema       # strict subset: additionalProperties:false, all fields required or defaulted
  output_schema?: JSONSchema
  annotations: {
    read_only:     bool,          # no side effects
    destructive:   bool,          # may delete/overwrite
    idempotent:    bool,          # safe to retry
    open_world:    bool,          # touches systems outside the workspace (network, email...)
    parallel_safe: bool           # may run concurrently with other parallel_safe calls
  }
  permission:    "read" | "write" | "dangerous"
  timeout_ms:    int
  max_result_tokens: int          # results are truncated/paginated beyond this, with a notice
}
```

Annotations mirror MCP tool annotations so MCP tools map onto them without loss.

**Tool design rules** (enforced by lint in `tools/`, see 04):

- Consolidate multi-step workflows into one tool rather than wrapping every API endpoint.
- Return names and human-meaningful identifiers, not opaque UUIDs alone.
- Offer `response_format: "concise" | "detailed"` on tools whose output can be large.
- Errors are actionable text that tells the model what to change ("path must be absolute; did you mean /repo/src/app.ts?").
- Arguments are mistake-proof: absolute paths, explicit IDs, enums over free text.

## 4. Trajectory events

Every run writes one JSONL file. Each line is an event:

```text
Event {
  v:        "harnesskit/0.1"
  run_id:   string               # ULID
  seq:      int                  # strictly increasing, gap-free
  ts:       RFC3339              # excluded from conformance comparison
  type:     EventType
  span?:    { id, parent? }      # nesting for sub-agents and parallel tools
  data:     object               # schema per type
}
```

| Event type | Emitted when | Key data |
|---|---|---|
| `run.started` | Run begins | harness, version, config hash, task id, model refs, budgets |
| `segment.started` | New context segment | segment index, reason (`start`, `compaction`, `reset`), seed summary ref |
| `step.started` | Before a model call | step index |
| `model.request` | Request sent | canonical request hash, token estimate, ModelRef |
| `model.response` | Response received | StepResult (message, stop, usage, latency) |
| `model.retry` | Retryable model error | error kind, attempt, delay |
| `model.fallback` | Refusal/overload routed elsewhere | from, to, reason |
| `adapter.dropped_part` | Opaque part dropped on model switch | part type, provider |
| `tool.call` | Tool execution begins | call id, name, input, permission |
| `tool.result` | Tool execution ends | call id, is_error, truncated, duration, result |
| `approval.requested` / `approval.resolved` | Gate fires / human responds | policy, decision, actor |
| `context.applied` | A context policy changed the view | policy, tokens before/after |
| `memory.read` / `memory.write` | Memory store access | scope, key/query, size |
| `checkpoint.saved` | State persisted | checkpoint ref, step |
| `verify.result` | Verifier ran | verifier, verdict, evidence ref |
| `budget.warning` / `budget.exceeded` | Thresholds crossed | budget kind, used, limit |
| `agent.delegated` / `agent.returned` | Sub-agent lifecycle | child run id, task, summary |
| `run.finished` | Run ends | outcome (`success`, `failure`, `budget_exhausted`, `cancelled`, `error`), reason, totals |

Large payloads (file contents, screenshots) are stored as content-addressed blobs next to the trajectory and referenced by hash.

**Redaction:** values that match secret patterns or come from declared secret sources are replaced with `«redacted:<name>»` before writing.

## 5. Model capabilities

```text
ModelCapabilities {
  context_window: int,  max_output_tokens: int
  tools: {
    parallel_calls: bool, strict_schemas: bool, forced_choice: bool
  }
  structured_output: bool
  reasoning: {
    mode:    "none" | "budget" | "adaptive" | "always_on"
    returns: "none" | "summary" | "opaque_required"   # opaque_required ⇒ must echo blocks back
    effort_levels: string[]
  }
  caching:   "none" | "automatic" | "explicit"
  server_compaction: bool,  context_clearing: bool
  mid_conversation_system: bool
  refusal_stop: bool
  modalities: { image: bool, pdf: bool, audio: bool }
  pricing?: { input_per_mtok, output_per_mtok, cache_read_per_mtok, as_of: date }
}
```

Capabilities are shipped as a data table per adapter (`capabilities/<provider>.json`), dated, and overridable from `harness.config`. Harnesses and primitives declare their **required** and **preferred** capabilities; the runtime refuses to start a run that lacks a required capability, with a clear error.

## 6. Canonical JSON and hashing

- Canonicalisation follows **RFC 8785 (JCS)**: sorted keys, minimal number encoding, UTF-8, no insignificant whitespace.
- `request_hash = sha256(JCS(StepRequest without provider_options.*.cache_hints))`.
- All three languages must produce identical hashes for identical requests. This is what lets a single cassette serve TS, Python and Rust (03 §6), and it is the first conformance test.

## 7. Harness process protocol (`harnesskit/1`)

A harness implementation in any language can run as a process that speaks JSONL over stdio. The eval runner, CLI and conformance suite only ever talk to harnesses through this protocol.

```
runner                                          harness process
  │  {"id":1,"method":"initialize",                │
  │   "params":{"protocol":"harnesskit/1"}}  ────▶ │
  │ ◀──── {"id":1,"result":{"harness":"coding",    │
  │        "version":"0.1.0","lang":"rust",        │
  │        "requires":["tools.parallel_calls"]}}   │
  │                                                │
  │  {"id":2,"method":"run","params":{             │
  │    "task":{...},"workspace":"/tmp/ws-17",      │
  │    "model":"anthropic:claude-opus-5-5",        │
  │    "budgets":{...},"trial":3,                  │
  │    "cassette":{"mode":"replay","path":"..."}}} ▶│
  │ ◀──── {"method":"event","params":{Event}}  ×N  │   (streamed trajectory)
  │ ◀──── {"method":"approval.request",...}        │   (runner answers per policy)
  │  {"id":3,"method":"approval.respond",...} ───▶ │
  │ ◀──── {"id":2,"result":{"outcome":"success",   │
  │        "artifacts":[...],"trajectory":"..."}}  │
  │  {"id":4,"method":"cancel","params":{...}} ──▶ │   (optional)
  │  {"id":5,"method":"shutdown"}  ─────────────▶  │
```

- Requests/responses follow JSON-RPC 2.0 framing, one object per line; notifications (`event`) carry no `id`.
- `stderr` is free-form logging and is never parsed.
- Cassette modes: `live` (real calls), `record` (real calls, saved), `replay` (no network; a missing cassette entry is an error).
- Exit codes: `0` clean shutdown, `2` protocol error, `3` unsupported capability, other values are crashes.

## 8. Versioning

- `spec/VERSION` follows `harnesskit/MAJOR.MINOR`. Minor versions add optional fields and event types; major versions may break.
- Every event carries `v`. Readers must ignore unknown event types and unknown fields.
- The protocol version (`harnesskit/1`) is versioned separately from the data spec.
