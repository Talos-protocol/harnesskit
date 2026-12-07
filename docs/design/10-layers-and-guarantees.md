# 10 — Layer Map and Guarantees

Status: **Draft** · Purpose: one place that lists every layer of HarnessKit, what each owns, and **exactly what we promise**.

HarnessKit is not only a set of harnesses. A harness that solves tasks but can't be reproduced, crashes and loses a day of work, or "remembers" things nobody can audit would break the promises on our site ("reproducible benchmarks", "production-ready", "entirely yours"). This document is the contract.

---

## 1. The layer stack

```
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│ L1  INTERFACES       CLI · language APIs (TS/Py/Rust) · harness process protocol         │ 07, 01 §7
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ L2  HARNESSES        phases · profiles · case files · prompts                            │ 05
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ L3  PRIMITIVES       context · memory · execution · routing · tools · security ·        │ 04
│                      reliability · evaluation                                            │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ L4  RUNTIME          loop state machine · hooks · budgets · context pipeline · sub-agents│ 02
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ L5  DURABLE EXECUTION  journal · deterministic orchestration · side-effect classes ·    │ 12
│                      checkpoints · executors · timers & signals · leases                 │
├────────────────────────────────────┬──────────────────────────────────────────────────────┤
│ L6  MEMORY                         │ L7  ENVIRONMENTS                                     │
│ tiers M0–M5 · write/read paths ·   │ probe · fingerprint · drift · sandbox drivers ·      │
│ versioned snapshots · blackboard   │ snapshots · network/clock/data controls · capsules   │
│                                 13 │                                                   11 │
├────────────────────────────────────┴──────────────────────────────────────────────────────┤
│ L8  MODEL ADAPTERS   normalized spec · capabilities · cassettes                          │ 03
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ L9  INTEGRATIONS     MCP · A2A · observability backends · VCS · issue trackers           │ 04 §5
╞═══════════════════════════════════════════════════════════════════════════════════════════╡
│ X1  SECURITY (cross-cutting)        permissions · approvals · secrets · untrusted content│ 04 §6
│ X2  SELF-OBSERVABILITY              trajectories · OpenTelemetry export · cost · metrics │ 12 §9
│ X3  EVALS & REPRODUCIBILITY         conformance · suites · run manifests · repro levels  │ 06, 11 §2
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

| Layer | Owns | Does not own |
|---|---|---|
| L1 Interfaces | How users and other programs start, inspect, resume and replay runs | Any agent logic |
| L2 Harnesses | What the agent does for a task type; which patterns run in which profile | How steps survive crashes; where code runs |
| L3 Primitives | Reusable behaviours with one interface each | Orchestration and persistence |
| L4 Runtime | One run's control flow: steps, hooks, budgets, context | Persistence (delegates to L5), sandboxes (L7) |
| **L5 Durable execution** | That a run survives crashes, restarts, deploys and long waits, and that side effects happen once | What the steps do |
| **L6 Memory** | Knowledge that outlives a context window, a run or a project, with provenance and versioning | The working context (that's L4's context pipeline) |
| **L7 Environments** | Where tools and code execute, and making that place rebuildable bit-for-bit | Model behaviour |
| L8 Adapters | Talking to model providers; recording and replaying model I/O | Prompting strategy |
| L9 Integrations | Connections to external systems | Policy on when to use them |
| X1–X3 | Cross-cutting guarantees | — |

## 2. How one run flows through the layers

```
 harnesskit run bug-triage --issue 4812
   │ L1  parse, load config, resolve harness version
   ▼
 L5  create run record + journal; acquire lease; write run manifest
   │
   ▼
 L7  probe the environment → fingerprint to env.json (env_hash) → start sandbox (local, or the user's image)
   │
   ▼
 L6  open memory snapshot vN (read-only for this run) → retrieve relevant lessons, past issues
   │
   ▼
 L2/L4  phase loop: every model call, tool call, timer, approval is a journaled activity (L5)
   │         model calls → L8 (recorded) · tools → L7 sandbox / L9 integrations · X1 checks
   │
   ▼  crash? → lease expires → another worker replays the journal, skips completed activities,
   │           reconciles in-flight side effects, continues (L5)
   ▼
 FINALIZE  outcome · repro capsule (L7) · proposed memory writes → gated → snapshot vN+1 (L6)
           trajectory + manifest + cassettes → reproducible artefact (X3)
```

## 3. The promise ledger

What we say on the site, what it means precisely, and what we explicitly do **not** promise.

| Claim | We guarantee | We do not guarantee | Mechanism |
|---|---|---|---|
| **Reproducible runs** | Any finished run can be **replayed exactly** from its trajectory and cassettes (repro level R1), with no network or model calls; its environment fingerprint is recorded | That a *live* re-run with a model gives the same output; models are not deterministic | 11 §2, 03 §6 |
| **Honest environments** | Every run and repro capsule **records an environment fingerprint** (`env_hash`), and any drift from it is **reported** by severity (code, toolchain, deps, platform) | Rebuilding or managing environments: the user owns toolchains, images and services; HarnessKit detects them (ADR-015) | 11 |
| **Reproducible benchmarks** | Re-running a published suite with the published config reproduces the metrics **within the published confidence intervals** (R3) | Identical per-task results | 06, 11 §2 |
| **Reproducible bugs (triage)** | A "reproduced" triage verdict ships with a **repro capsule** that records the environment it failed in; re-running it reports drift and tells `fixed` apart from `env-drift` | Reproduction in an environment that drifted from the recorded one; production-only bugs are labelled "not reproduced" with re-runnable query evidence instead | 11 §8 |
| **Durable execution** | A run survives process crashes, machine restarts and deploys, and resumes from its last completed activity without redoing completed work | Recovery if the journal storage itself is lost (back it up like any database) | 12 |
| **Side effects happen once** | Idempotent and keyed side effects execute **at most once** after success is recorded; non-idempotent effects with unknown outcome are **reconciled, never blindly retried** | Exactly-once for external systems that offer neither idempotency keys nor a way to check state; those go to a human | 12 §4 |
| **Long waits are free** | Runs waiting for approvals or timers hold no process and no sandbox, for days if needed | — | 12 §6 |
| **Memory you can audit** | Every memory item has provenance (run, step, evidence), can be inspected, edited and deleted, and each run records which memory version it read | That memory improves every task; it must win its evals to be on by default | 13 |
| **Entirely yours** | All of the above works locally with files and SQLite, with no hosted service | Team-scale throughput on the local executor; that needs the queue executor and a database you run | 12 §5, 13 §7 |
| **Model agnostic** | Every layer above is provider-neutral; capability gaps are handled by documented fallbacks | Equal quality across models; evals publish the differences | 03 |

## 4. Reproducibility levels (used across all layers)

| Level | Name | What can be done | Requires |
|---|---|---|---|
| **R0** | Recorded | Inspect everything that happened | Trajectory + blobs + manifest |
| **R1** | Replayable | Re-execute the run **exactly**, offline, in any of the three languages | R0 + model cassettes + HTTP cassettes + environment fingerprint + memory snapshot ref |
| **R2** | Re-executable | Re-run with live models in an environment with the same `env_hash` (provided by the user; drift is reported) | R1 + a matching environment |
| **R3** | Statistically reproducible | Re-run a suite and reproduce metrics within CIs | R2 + suite version + matrix + enough trials |

Every run records its level in the manifest. Harness defaults: **all runs reach R1**; eval runs reach R3.

## 5. What is new versus earlier docs

| Topic | Earlier | Now |
|---|---|---|
| Environments | `Sandbox` interface + snapshot/fork pattern | Detection layer (ADR-015): probe, fingerprint, drift, drivers that reuse the user's image, determinism controls, triage repro capsules (11) |
| Durability | Per-step checkpoints + trajectory | Full layer: journal semantics, replay-safe orchestration, side-effect classes, executors, leases, timers, signals, versioning, crash-injection conformance (12) |
| Memory | Three store primitives + experience memory | Full layer: six tiers, write/read paths, versioned snapshots, poisoning and privacy controls, per-agent usage, memory evals (13) |
