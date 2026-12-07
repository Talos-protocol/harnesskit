# 04 — Primitives

Status: **Draft** · Owns: `registry/primitives/*` · Depends on: runtime, core

Primitives are the registry components behind the eight categories on the site. Each one:

- implements **one interface** defined below (identical names in TS, Python and Rust);
- ships as a copyable folder per language, plus `README.md` (purpose, trade-offs, failure modes) and `evals/` (component eval, 06 §2);
- declares `requires` / `prefers` capabilities and the hooks it installs;
- is stateless, or implements `snapshot()` / `restore()` for checkpoints.

Registry item IDs are given as `category/name`.

---

## 1. Context engineering

```text
interface ContextPolicy {
  id: string
  requires?: Capability[]
  apply(view: ContextView, budget: TokenBudget): ContextView | SegmentReset
}
```

| Item | Behaviour | Trade-off |
|---|---|---|
| `context/result-truncation` | Caps each tool result at `max_result_tokens`, with a pagination handle and a notice | Cheapest; the model may need extra calls to page |
| `context/provider-compaction` | Turns on server compaction / tool-result clearing when the model supports it | Best quality per token; provider-specific |
| `context/segment-reset` | At a threshold, writes a structured summary and starts a new segment | Portable; summary quality is the risk (tune for recall first, then precision) |
| `context/token-budget` | Estimates request size, emits `budget.warning`, blocks requests over the window | Pure guard rail |
| `context/handles` | Tools return handles (paths, URLs, query IDs) instead of bodies; the model fetches on demand (just-in-time retrieval) | Slower exploration, far smaller context |

The segment-reset summary has a fixed schema: `goal`, `decisions`, `open_issues`, `files_touched`, `next_steps`, so it can be graded by the component eval.

## 2. Memory

> The full memory architecture (tiers, write/read paths, snapshots, safety) is in [13 — Memory](13-memory.md).

```text
interface MemoryStore {
  scopes: ("session" | "episodic" | "semantic")[]
  get(scope, key) / put(scope, key, value, meta) / search(scope, query, k) / list(scope, prefix)
}
```

| Item | Scope | Backend |
|---|---|---|
| `memory/notes` | session, episodic | Markdown + JSON files in the workspace (structured note-taking: `NOTES.md`, `progress.json`) |
| `memory/sqlite` | episodic | SQLite; full-text search |
| `memory/vector` | semantic | Pluggable `Embedder` + local index (default) or external vector store |

- Exposed to the model as tools (`memory_read`, `memory_write`, `memory_search`), plus an optional `beforeModel` hook that injects a small, relevant digest.
- Memory content is marked `untrusted` when it originated from tools or other agents.
- Writes are events (`memory.write`), so memory state is reconstructable from the trajectory.

## 3. Execution loops

The runtime loop (02) is the ReAct baseline. Strategies change *how* steps are organised.

```text
interface Strategy { id: string; run(task, rt: Runtime): Outcome }
```

| Item | Shape | Good for | Risk |
|---|---|---|---|
| `execution/react` | think → act → observe, until verified | Open-ended tool use | Wanders on long tasks |
| `execution/plan-execute` | Planner emits a plan (structured), executor runs steps, replan on failure | Multi-step tasks with clear decomposition | Stale plans; replanning cost |
| `execution/reflection` | Act, then critic pass (same or different model) before committing | Quality-sensitive outputs | Doubles cost; critic can rubber-stamp |
| `execution/adaptive` | A cheap classifier picks a strategy per task | Mixed workloads | Misrouting; needs its own eval |

Workflow combinators (deterministic code, no model in control):

| Combinator | Pattern |
|---|---|
| `chain(steps…)` | Prompt chaining with programmatic gates between steps |
| `route(classifier, branches)` | Routing to specialised prompts or models |
| `parallel(sections…)` / `vote(n, judge)` | Parallelisation: sectioning or voting |
| `orchestrate(planner, worker)` | Orchestrator-workers with runtime-decided subtasks (uses sub-agents, 02 §7) |
| `optimize(generator, evaluator, max_rounds)` | Evaluator-optimizer loop with explicit criteria |

## 4. Model routing

```text
interface Router { select(req: StepRequest, ctx): ModelRef; onFailure(err, ctx): ModelRef | null }
```

| Item | Policy |
|---|---|
| `routing/static` | One model per role (`main`, `worker`, `judge`) from config |
| `routing/capability` | First model in a preference list that has the required capabilities |
| `routing/cost-tier` | Cheapest model whose eval score for the task tag clears a threshold (scores from 06) |
| `routing/fallback` | Ordered chain on refusal, overload or capacity errors, with `model.fallback` events |

Rule: **route at sub-agent boundaries, not mid-conversation.** Switching models inside one conversation invalidates prompt caches and drops opaque reasoning parts. `routing/fallback` is the one exception, and it records the cost.

## 5. Tools and protocols

| Item | Provides |
|---|---|
| `tools/registry` | Tool registration, schema validation, deterministic ordering, lint for naming, descriptions and annotations |
| `tools/fs` | `fs_read`, `fs_edit` (**rejects stale writes** if the file changed since last read), `fs_search`, `fs_list`; absolute paths only |
| `tools/shell` | `shell_run` with timeout, output caps and working-directory pinning; runs inside the configured sandbox. Its description states only what the driver enforces (`Sandbox.capabilities`): "No network access" only when `network: "blocked"`. A best-effort analyzer (`analyzeShell`) lists the paths a command may write, for guards; what it cannot place is reported as `unresolved`, never guessed |
| `tools/http` | `http_fetch` with allow/deny domains, size caps, response marked untrusted |
| `tools/mcp` | MCP client (stdio + streamable HTTP); maps MCP annotations to `ToolSpec.annotations` |
| `tools/a2a` | Agent2Agent client/server: expose a harness as an agent, or call remote agents as tools |
| `tools/observability` | Read-only `ObservabilityProvider` interface over metrics, logs, traces, error groups, change logs (deploys, flags, config) and SLOs. Code-side summarization (baselines, change-point detection, log-template clustering, top contributing dimensions), PII redaction before model context, per-run query budgets and cardinality limits, every query recorded as evidence. Adapters: OpenTelemetry-native backends first, vendors via their APIs or MCP servers; a fixture backend for deterministic evals |
| `tools/output` | Truncation, pagination and `response_format: concise | detailed` helpers |

Rule of thumb: start with a broad tool (shell) for breadth; promote an action to a dedicated tool when it needs to be gated, rendered, audited or run in parallel.

## 6. Security

| Item | Behaviour |
|---|---|
| `security/permissions` | Allow / ask / deny rules matched on tool name + argument patterns (e.g. `shell_run(cmd~"^git push")` → ask) |
| `security/approval-gate` | Human-in-the-loop channel interface (`ApprovalChannel`: CLI prompt, webhook, protocol message); timeouts default to deny |
| `security/sandbox` (drivers and reproducibility: [11](11-environments.md)) | `Sandbox` interface: `local` (dev only), `container` (Docker/Podman), `remote` (user-provided). File and network policy per sandbox. Each driver reports `capabilities: { network: "blocked" \| "unrestricted", filesystem: "workspace-only" \| "host" }`; only `container` (`--network none`, read-only root) reports `blocked`. Tool descriptions and prompts derive from it, so the model is never told about isolation that does not exist. |
| `security/secrets` | Scoped credentials per tool, injected at execution time, never placed in model context; redaction in trajectories. Reference: `createRedactor()` (`ts/src/runtime/redact.ts`) replaces values of host env vars with secret-looking names (`*_KEY`, `*_TOKEN`, `*_SECRET`, `PASSWORD`, …; values of 8+ characters, not paths) and common key formats (`sk-…`, `sk-ant-…`, `ghp_…`, `AKIA…`, bearer tokens, URL passwords, PEM blocks) with `[REDACTED:<kind>]`. The loop applies it **inside the tool's activity**, before the result enters the conversation or the journal: redacting only the journal would make replayed conversations, and so request hashes, differ from the original run. It is deterministic for a fixed environment; replay never re-redacts, because journaled results are returned verbatim. TS-only for now: Python and Rust loops do not redact yet, so conformance cases contain no secrets. |
| `security/untrusted-content` | Marks and fences tool/web/agent output; instructs the model to treat it as data; flags instruction-like content |

Defaults: `dangerous` tools always ask; `open_world` + `destructive` tools ask; sandboxes default to no network except allow-listed domains.

## 7. Reliability

| Item | Behaviour |
|---|---|
| `reliability/checkpoint` | Checkpoint store (filesystem default, pluggable); resume command |
| `reliability/retry` | Retry policies for tools (idempotent only) and models |
| `reliability/idempotency` | Idempotency keys for `open_world` tools; "unknown outcome" handling on resume |
| `reliability/progress` | Long-running pattern: a **JSON** feature/task list where only status fields may change, a progress log, a git commit per completed unit, and an `init` script, so a fresh context can recover state |
| `reliability/circuit-breaker` | Stops calling a tool or provider after repeated failures; surfaces it to the model |

## 8. Evaluation (runtime side)

Offline evals are in 06. These primitives run **inside** a harness.

```text
interface Verifier { id: string; verify(ctx, outcome): Verdict { pass: bool, score?: number, evidence: string, evidence_ref? } }
```

| Item | Verifies with |
|---|---|
| `evaluation/exec` | Commands (tests, type-check, lint); pass on exit code |
| `evaluation/schema` | Output validates against a JSON Schema |
| `evaluation/e2e` | Browser/API end-to-end checks the way a user would exercise the feature |
| `evaluation/judge` | Rubric-based model judge (pinned model, rubric file, calibrated per 06 §4) |
| `evaluation/trajectory` | Online trajectory checks: loops, repeated failing calls, budget burn rate |

Verifiers feed `VERIFY` (02 §1). Evidence is concise and actionable, because it goes back to the model on failure.
