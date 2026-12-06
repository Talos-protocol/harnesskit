# 02 — Runtime

Status: **Draft** · Owns: `runtime/` registry item (copied into user repos) · Depends on: core, an adapter

The runtime is the execution engine every harness is built on. It is deliberately small: a state machine, a hook pipeline, a tool executor, a context pipeline, budgets and checkpoints. Everything domain-specific is a primitive or a harness.

---

## 1. Loop state machine

```
                ┌──────────────────────────────────────────────────────┐
                ▼                                                      │
  INIT ──▶ PREPARE_CONTEXT ──▶ MODEL_STEP ──┬─ tool_use ──▶ AUTHORIZE ──▶ EXECUTE_TOOLS ──▶ OBSERVE ──▶ CHECKPOINT
                ▲                           │                   │ deny                                   │
                │                           │                   └──▶ (denial returned as tool result) ───┤
                │                           ├─ end_turn ──▶ VERIFY ──┬─ pass ──▶ FINALIZE ──▶ DONE        │
                │                           │                        └─ fail ──▶ FEEDBACK ───────────────┤
                │                           ├─ max_tokens ──▶ CONTINUE (bounded) ────────────────────────┤
                │                           ├─ pause ──────▶ RESUME_PROVIDER_TURN ───────────────────────┤
                │                           └─ refusal ────▶ FALLBACK ──┬─ routed ───────────────────────┤
                │                                                       └─ none ──▶ FINALIZE (failure)   │
                └────────────────────────────────────────────────────────────────────────────────────────┘
  Any state ──▶ budget exceeded ──▶ FINALIZE (graceful: last checkpoint + summary) ──▶ DONE
  Any state ──▶ cancel           ──▶ FINALIZE (cancelled)
```

| State | Responsibility |
|---|---|
| `PREPARE_CONTEXT` | Run the context pipeline (§6) to build the view sent to the model. Inject budget notices. |
| `MODEL_STEP` | Call the adapter with retries (03 §5). Emit `model.request` / `model.response`. |
| `AUTHORIZE` | Run `beforeTool` hooks: permission policy, approval gates, argument validation. |
| `EXECUTE_TOOLS` | Run approved calls. `parallel_safe` calls run concurrently; others run in order. Results are returned **in call order, in one message**. |
| `OBSERVE` | Truncate/paginate oversize results, mark untrusted content, run `afterTool` hooks. |
| `CHECKPOINT` | Persist state at the step boundary (§5). |
| `VERIFY` | Run the harness's verifiers. `end_turn` alone never finishes a run unless the harness declares `verify: none`. |
| `FEEDBACK` | Turn verifier evidence into a concise, actionable message and continue. Bounded by `max_verify_attempts`. |
| `FINALIZE` | Write `run.finished` with outcome and totals; flush blobs; release resources. |

## 2. Hooks

Hooks are the only extension mechanism the runtime needs. Primitives (security, reliability, memory, evaluation) are mostly bundles of hooks.

| Hook | Called | May return |
|---|---|---|
| `beforeRun(ctx)` | Once at INIT | `Continue` · `Halt(reason)` |
| `beforeModel(ctx, request)` | Before each model call | `Continue` · `Modify(request)` · `Halt` |
| `afterModel(ctx, result)` | After each model call | `Continue` · `Halt` |
| `beforeTool(ctx, call)` | Per tool call | `Continue` · `Modify(call)` · `Deny(reason)` · `AskApproval(policy)` · `Halt` |
| `afterTool(ctx, call, result)` | Per tool result | `Continue` · `Modify(result)` · `Halt` |
| `onVerify(ctx, verdicts)` | After VERIFY | `Continue` · `Halt` |
| `afterRun(ctx, outcome)` | Once at FINALIZE | — |

- Hooks run in config order; **security hooks are always first** and cannot be reordered after reliability or memory hooks.
- `Modify(request)` may only append. A hook that changes existing messages fails validation (ADR-003).
- `Deny(reason)` becomes an `is_error` tool result so the model can adapt, rather than an exception.

## 3. Budgets

```text
Budgets { max_steps, max_tokens, max_cost_usd, max_wall_clock_s, max_tool_calls, max_verify_attempts, max_depth }
```

- Checked at every state transition. At 80% the runtime appends a budget notice ("~6 steps remain; prioritise finishing and leaving a clean state").
- Exhaustion is a **graceful** outcome (`budget_exhausted`): checkpoint, progress note, summary. Never a crash.
- Where a provider supports advisory token budgets, the adapter passes the budget through so the model can pace itself (via `provider_options`).

## 4. Errors

| Class | Examples | Handling |
|---|---|---|
| `ModelError(retryable)` | rate limit, overloaded, timeout, 5xx | Retry with backoff + jitter, honouring `retry-after`. |
| `ModelError(fatal)` | invalid request, auth, unsupported capability | Fail run with `error`. Bug or config problem. |
| `Refusal` | `stop: refusal` | `FALLBACK` via routing policy; otherwise `failure` with the category recorded. |
| `ToolError` | command failed, file missing, HTTP 404 | **Not an exception.** Returned to the model as an actionable `is_error` result. |
| `HarnessError` | invariant broken, hook misbehaviour | Fail fast with `error`; trajectory kept for debugging. |
| `BudgetExceeded` / `Cancelled` | — | Graceful finalize. |

## 5. Checkpoints and resume

> Superseded in depth by [12 — Durable Execution](12-durable-execution.md): checkpoints are a replay optimisation over the journal.

```text
Checkpoint {
  run_id, step, segment,
  trajectory_seq,                       # resume replays events up to here
  budgets_used,
  component_state: { [component_id]: JSON }   # each stateful primitive implements snapshot()/restore()
  inflight_tools: ToolCall[]            # calls started but not finished
}
```

- Saved after every `OBSERVE`, by default to `.harness/runs/<run_id>/checkpoints/`.
- On resume, in-flight **non-idempotent** calls are not retried. The model is told: "the previous `deploy_preview` call has an unknown outcome; check its state before retrying."
- Because history is append-only and the trajectory is the source of truth, resume is "rebuild state from events up to `trajectory_seq`, then continue".

## 6. Context pipeline

The canonical history is append-only. The **view** sent to the model is produced by an ordered list of context policies (implemented in the context primitives, 04 §1), constrained to three sanctioned operations:

| Operation | What it does | Append-only safe because |
|---|---|---|
| **Provider-native compaction / clearing** | Ask the provider to compact or clear old tool results server-side | The provider manages its own state; the runtime keeps returning its blocks verbatim. |
| **Result truncation at write time** | Oversize tool results are truncated/paginated *before* they enter history | Nothing already in history changes. |
| **Segment reset** | Start a new segment seeded with a structured summary, the progress file and the task | Old segments are archived in the trajectory and never re-sent or edited. |

Policies declare `requires` capabilities. If server compaction is unavailable, the pipeline falls back to segment reset at the configured threshold.

Ordering inside a request is cache-aware: stable system prefix → tool definitions (sorted) → segment seed → conversation. Mid-run instructions are appended (as mid-conversation system messages where the model supports them, otherwise as a marked harness-origin user part), never spliced into the system prompt.

## 7. Sub-agents

A sub-agent is a **child run**: its own runtime, segment and budget, a span under the parent, and a result contract.

```text
delegate(task: TaskSpec, opts: { model?, tools, budgets, return_schema }) -> ChildResult
ChildResult { outcome, summary (≤ 2k tokens by default), artifacts, child_run_id }
```

- The parent sees only `summary` and `artifacts`, never the child's full context. This is the main defence against context bloat in research and orchestration harnesses.
- `max_depth` bounds recursion (default 2).
- Child models are chosen by the routing primitive. Switching models at a sub-agent boundary keeps the parent's prompt cache intact.

## 8. Language surfaces

Same semantics everywhere; idiomatic shapes per language.

```ts
// TypeScript
const run = harness.run(task, { model, budgets, signal });      // AbortSignal
for await (const event of run.events) render(event);
const outcome = await run.result;
```

```python
# Python (async-first; sync facade: harness.run_sync)
run = harness.run(task, model=model, budgets=budgets)
async for event in run.events():
    render(event)
outcome = await run.result()        # cancellation via asyncio task cancel
```

```rust
// Rust (tokio)
let mut run = harness.run(task, RunOptions { model, budgets, cancel: token.clone() });
while let Some(event) = run.events.next().await { render(&event?); }
let outcome = run.result().await?;  // tokio_util::sync::CancellationToken
```

Interface names are shared (`Harness`, `Run`, `Hook`, `Tool`, `ContextPolicy`, `MemoryStore`, `Router`, `Verifier`) so documentation and diagrams apply to all three languages.
