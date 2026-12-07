# 12 — Durable Execution

Status: **Draft** · Layer: L5 · Owns: journal, executors, leases, timers, signals, run versioning · Depends on: 01 (events), 02 (runtime)

Agent runs are long, expensive and full of side effects. A coding run can take an hour and cost tens of dollars; a multi-agent project can run for days; a triage escalation can wait a weekend for approval. If a process crashes, a laptop sleeps or a deploy restarts workers, a run must **continue from where it was, without redoing paid work and without repeating side effects**.

The approach is **durable execution by journaling**: the same model used by durable workflow engines (Temporal, Restate, DBOS and similar), built on the trajectory we already record, and runnable with nothing more than a local SQLite file.

---

## 1. The core idea

```
 harness code (orchestration)            journal (append-only, per run)
 ──────────────────────────────           ───────────────────────────────────────────────
 intake = ctx.step("intake", …)    ──▶   #12 activity.completed  intake      → result R12
 env    = ctx.env.start(lock)      ──▶   #13 activity.completed  env.start   → sandbox S
 resp   = ctx.model(request)       ──▶   #14 activity.completed  model.call  → StepResult
 out    = ctx.tool("shell_run", …) ──▶   #15 activity.started    shell_run   (key k15)
                    💥 crash
 ─── resume on any worker ───
 replay: #12–#14 return recorded results instantly (no model call, no re-bill)
         #15 started but not completed → classify side effect → re-run / reconcile (§4)
```

1. **Orchestration code is replayed; side effects are not.** Every interaction with the outside world (model call, tool call, sandbox operation, memory write, timer, human approval) is an **activity** whose result is written to the journal before the code continues.
2. On resume, the runtime re-executes the harness code from the top. Each activity call is matched to its journal entry by sequence number and **returns the recorded result** instead of running again.
3. When replay reaches the first activity without a completed entry, execution becomes live again.

This is the same mechanism as cassette replay (03 §6): **R1 reproducibility and crash recovery are one feature.**

## 2. The journal

The journal **is** the trajectory (01 §4), extended with execution events:

| Event | Meaning |
|---|---|
| `activity.scheduled` / `activity.started` / `activity.completed` / `activity.failed` | Lifecycle of every side-effecting call, with idempotency key and attempt |
| `timer.set` / `timer.fired` | Durable sleeps and deadlines |
| `signal.received` | External input: approval decisions, human answers, cancel requests, and service-mode requests from an external agent (`signal: "session.request"`, [15 §5.3](15-harness-kernel.md)) |
| `lease.acquired` / `lease.renewed` / `lease.lost` | Which worker owns the run |
| `checkpoint.saved` | State snapshot for fast resume (§7) |
| `run.suspended` / `run.resumed` | Waiting with no worker attached |
| `version.pinned` | Harness version the run executes |

Writes are **append-only and fsync'd** (or committed in a transaction) before the activity's result is returned to the harness code. A result that isn't in the journal didn't happen, from the runtime's point of view.

## 3. Replay-safe orchestration

For replay to work, harness orchestration code must be **deterministic given the journal**. Rules, enforced by lint rules in all three languages and by conformance tests:

| Forbidden in orchestration code | Use instead |
|---|---|
| Reading the clock (`Date.now()`, `time.time()`, `SystemTime::now()`) | `ctx.now()`: journaled |
| Random numbers | `ctx.random()`: seeded and journaled |
| Network, filesystem, subprocess calls | `ctx.tool(...)`, `ctx.env.exec(...)`: activities |
| Model calls through an SDK directly | `ctx.model(...)`: activity |
| Iterating hash maps whose order is unspecified | Sorted iteration |
| Reading environment variables or config mid-run | Values captured in the run manifest at start |

Phase code (05) is written against `ctx`, so harness authors get this by default. **Inside** activities (tool implementations, adapters), anything goes; they run once and their results are recorded.

## 4. Side-effect classes

Not every activity can be retried the same way. Every tool declares a class (from its annotations, 01 §3):

| Class | Examples | If a crash happens mid-call |
|---|---|---|
| **Pure / read-only** | `fs_read`, `code_search`, `obs_metrics_query`, model calls | Re-run. Model calls are re-billed only if no response was journaled |
| **Sandbox-local** | `code_edit`, `shell_run` inside the sandbox | Restore the sandbox to the last snapshot linked to the journal, then re-run |
| **Idempotent external** | Set a label, upsert a comment by key, create a branch with a fixed name | Re-run with the **same idempotency key**; the external system dedupes |
| **Non-idempotent external** | Post a message, page on-call, merge a PR, send email | **Never blindly retried.** Run the tool's `reconcile(key)` probe to check whether it happened (e.g. "does a comment with marker k15 exist?"). If it can't tell, the run suspends with `unknown_outcome` and asks a human |

Every external activity carries an idempotency key `run_id:seq`, embedded where the target allows it (request header, comment marker, branch name), which is what makes `reconcile` possible.

## 5. Executors

The runtime is the same in every deployment; the executor decides where runs live.

| Executor | Storage | Workers | For |
|---|---|---|---|
| `inline` | SQLite file in `.harness/` | The current process | Local development, CLI runs, CI. **Default; no services needed** |
| `queue` | Postgres (journal + task queue) | A pool of worker processes on any machines | Teams, many concurrent runs, long-running work |
| `engine:<name>` | The engine's own | The engine's workers | Teams already running a durable workflow engine (Temporal, Restate, DBOS…). Optional adapters, built after v0 on demand |

Executors implement one interface:

```text
interface Executor {
  start(run_spec) -> RunHandle
  append(run_id, event) / read(run_id, from_seq) -> Event[]
  claim(worker_id, lease_ttl) -> RunId | null       # queue executor
  renew(run_id, lease) / release(run_id)
  set_timer(run_id, at) / signal(run_id, signal)
  list(filter) / cancel(run_id)
}
```

### Leases (queue executor)

- One worker owns a run at a time, via a **lease** with a TTL (e.g. 60s), renewed by heartbeat.
- If a worker dies, the lease expires and another worker claims the run and replays it.
- **Fencing:** every journal append carries the lease epoch. Appends from a worker whose lease was lost are rejected, so a "zombie" worker can't corrupt a run.

### Sandboxes and durability

Sandboxes are not durable themselves; they are **rebuilt**. The journal links each sandbox-mutating activity to a snapshot. On resume, the executor restores the newest snapshot at or before the resume point, then replays the sandbox-local activities after it (or re-runs them as live activities).

## 6. Waiting: timers, approvals and human input

- `ctx.sleep(duration)` and `ctx.deadline(at)` write a timer and **suspend** the run: no process, no sandbox, no cost while waiting.
- `ctx.await_signal("approval:escalate-4812", timeout)` suspends until a decision arrives through the CLI, a webhook, or the protocol (`approval.respond`). Timeouts default to *deny*.
- On wake, the run is claimed by any worker, replayed, and continues. A triage escalation approved on Monday continues on whatever worker is free; Friday's process is long gone.

## 7. Checkpoints (replay acceleration)

Replaying a long journal from the top is slow. At step boundaries the runtime writes a **checkpoint**: serialized orchestration state (case file, budgets used, component snapshots, phase position), the journal sequence it covers, and the linked sandbox snapshot. Resume starts from the latest checkpoint and replays only later events. Checkpoints are an optimisation: deleting them never loses data, because the journal remains authoritative.

## 8. Budgets, cancellation and multi-agent runs across resumes

- **Budgets survive crashes:** tokens, cost and steps are derived from the journal, so a resumed run can't exceed its budget by "forgetting" earlier spend.
- **Cancellation** is a signal. It propagates to child runs and to in-flight activities (AbortSignal / asyncio cancellation / CancellationToken). Cancelled runs still finalize: checkpoint, summary, cleanup.
- **Sub-agents and multi-agent tasks are child runs** with their own journals and leases, linked to the parent by `span` and `parent_run_id`. A parent waiting on children is suspended, not polling. If a child's worker dies, only the child resumes.
- **Merge queue and blackboard writes** are activities too, so a crash mid-merge is reconciled (the merge either landed on the integration branch or it didn't, which is checkable).

## 9. Versioning in-flight runs

Runs pin the harness version (`version.pinned`). Changing harness code while runs are in flight would break replay, so:

| Change | Rule |
|---|---|
| Patch (prompt wording, tool output formatting) | In-flight runs keep the pinned version until finish |
| New phase or reordered activities | Only new runs; in-flight runs finish on the old version |
| Explicit migration | Allowed at **segment boundaries** only, recorded as `version.migrated`, with a new checkpoint |

Workers can host several harness versions at once (versions are content-hashed copies in `.harness/versions/`).

## 10. Self-observability

- The journal exports to **OpenTelemetry** traces: run → phases → activities → model/tool calls, with tokens, cost and latency as attributes. Teams see harness runs in the tracing tools they already use.
- Metrics: runs by state (running, suspended, failed), resume count, replay duration, activity failure rate, unknown-outcome count, cost per run.
- `harnesskit runs list|show|resume|cancel|replay` operates on any executor.

## 11. Failure semantics: what happens when

| Crash point | Outcome |
|---|---|
| Before a model call returns | Call re-issued on resume (tokens may be spent twice for that one call) |
| After a model response is journaled | Response reused; **no re-bill** |
| During `shell_run` in the sandbox | Sandbox restored to the last snapshot; command re-run |
| During "post comment" (non-idempotent) | `reconcile(key)` checks for the marker; posts only if absent |
| During "page on-call" with no way to check | Run suspends `unknown_outcome`; a human confirms |
| During a merge in the merge queue | Integration branch checked for the merge commit; completes or retries |
| Worker host lost entirely | Lease expires; another worker claims and replays |
| Journal storage lost | Run lost. Back up the SQLite file or Postgres like any database |

## 12. Conformance: proving durability

- **Crash-injection suite (every PR, all three languages):** for each conformance case, kill the harness process at every activity boundary in turn, resume, and require the final normalized trajectory to equal the uninterrupted one. No duplicate external side effects allowed (checked against fake backends).
- **Zombie-worker test:** two workers on one run; the fenced one must fail to append.
- **Cross-language resume:** a run started by the TypeScript implementation can be resumed by Python or Rust from the same journal (the journal format is the spec).
- **Long-wait test:** suspend on approval, restart all workers, deliver the signal, require continuation.
