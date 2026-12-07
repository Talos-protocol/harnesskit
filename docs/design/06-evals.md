# 06 — Evals

Status: **Draft** · Owns: `evals/`, `conformance/` · Language: runner in Python (data tooling) or Rust (single binary). Decision in §8.

Evals are a product feature, not a test afterthought. Every harness ships with a suite, every published number is reproducible with one command, and every result links to raw trajectories.

---

## 1. Four layers

| Layer | Question it answers | Grading | Model calls | Cadence |
|---|---|---|---|---|
| **L1 Conformance** | Do TS, Python and Rust behave identically? | Exact match of normalized trajectories | None (cassettes) | Every PR |
| **L2 Component** | Does each primitive do its job? | Deterministic checks on fixed inputs | Cassettes, or a few live calls nightly | Every PR (cassette), nightly (live) |
| **L3 Harness tasks** | Does the harness solve realistic tasks? | Execution first; rubric judges only where unavoidable | Live | Release gate + weekly |
| **L4 Model matrix** | How do harness × model × strategy compare? | Same as L3, at scale with repeated trials | Live | Per release; published on the site |

### L1 Conformance

```
conformance/
├── cases/<case-id>/
│   ├── task.json                 # input to the harness via protocol
│   ├── cassette.jsonl            # recorded normalized model responses
│   ├── fixtures/                 # workspace files, fake tool backends
│   └── expected.trajectory.jsonl # golden normalized events
└── runner config
```

- The runner starts each language's harness via the protocol (01 §7) in `replay` mode and compares trajectories after normalisation (drop `ts`, normalise run IDs and blob paths).
- Required first cases: canonical JSON hashing, opaque-part echo, parallel tool ordering, denial-as-tool-result, budget exhaustion, checkpoint + resume, segment reset, refusal → fallback.
- Golden files are regenerated only by an explicit command and reviewed in the PR diff.

### L2 Component evals (examples)

| Primitive | Eval |
|---|---|
| `context/segment-reset` | Needle facts planted early must survive N resets (recall), and the summary stays under budget |
| `routing/fallback` | Injected refusals and overloads route correctly; cost recorded |
| `tools/fs` | Stale-write protection triggers on concurrent modification |
| `security/permissions` | Rule matrix: every (tool, args) pair gets the expected allow/ask/deny |
| `memory/vector` | Retrieval recall@k on a fixed corpus |
| `evaluation/judge` | Agreement with human labels on its calibration set (§4) |

## 2. Task suites

```
evals/suites/<suite>/
├── suite.yaml          # id, version, description, default budgets, grader config
├── tasks/<task-id>/
│   ├── task.yaml       # input, tags, split (dev | test), budget overrides, grader
│   ├── workspace/      # fixture repo or files (or a pinned git ref + patch)
│   └── hidden/         # hidden tests / reference answers, never mounted for the harness
└── CHANGELOG.md        # task additions/removals invalidate comparisons across versions
```

| Suite | Harness | Primary grader |
|---|---|---|
| `coding-tasks` | Coding Agent | Hidden tests (exec) |
| `coding-long` | Coding Agent (long mode) | Feature pass rate (exec + e2e) |
| `triage-labelled` | Bug Triage | Structured match against human labels |
| `research-qa` | Deep Research | Required-fact recall (judge) + citation support (fetch + judge) |
| `orchestration-projects` | Multi-Agent | Hidden tests + cost relative to the single-agent baseline |

**Split discipline:** `dev` tasks may be used for prompt and policy tuning; `test` tasks are only run for reporting. Tuning against `test` invalidates the suite version.

## 3. Graders

Preference order: **execution → structured match → model judge.**

| Grader | Use | Notes |
|---|---|---|
| `exec` | Tests, builds, scripts | Runs in a fresh sandbox against the harness's final workspace; the harness never sees `hidden/` |
| `match` | Labels, structured outputs | Field-level scoring with per-field weights |
| `judge` | Open-ended quality (research reports) | Pinned judge model, rubric file, structured verdict with evidence; calibrated (§4) |
| `trajectory` | Process metrics | Steps, tool errors, loops, budget burn, tests edited, approval requests |

Graders must never fail a correct answer on formatting alone. Graders have their own unit tests.

## 4. Judge calibration

- Every judge rubric has a **calibration set**: 30–100 outputs with human labels.
- A judge is usable only if its agreement with the human labels clears a threshold (e.g. Cohen's κ ≥ 0.6). Its agreement is published with the results.
- The judge model and rubric are versioned; changing either re-runs calibration.
- Where possible, a judge never grades its own model family's outputs in published comparisons; when unavoidable, this is disclosed.

## 5. Runner architecture

```
 matrix.yaml ──▶ planner ──▶ jobs: (suite, task, harness, lang, model, strategy, trial)
                               │
                               ▼
                      scheduler (concurrency + rate limits per provider + cost cap)
                               │
                ┌──────────────┼──────────────┐
                ▼              ▼              ▼
          sandbox (task workspace, network policy) ×N
                │  protocol client ⇄ harness process (TS | Py | Rust)
                ▼
          collector: trajectory + artifacts + usage ──▶ graders ──▶ results store (JSONL + Parquet)
                                                                          │
                                                                          ▼
                                                     report: tables, CIs, cost, links to traces
                                                     + site export (feeds the Benchmarks section)
```

- **Cost control:** a dry-run estimates cost from cassettes or token estimates; live runs require an explicit `--max-cost-usd`, and the scheduler stops at the cap.
- **Resumable:** completed jobs are keyed by `(job hash)` and skipped on re-run.
- **Pinned everything:** model IDs, harness version, suite version, judge version and container image digests are recorded with every result.

## 6. Metrics and statistics

| Metric | Definition |
|---|---|
| Task completion | Mean pass rate over tasks and trials, with a 95% bootstrap CI (resampling tasks) |
| Reliability (pass^k) | Probability all k trials of a task pass; reported for k = 1, 3, 5 |
| Tokens / run | Input, output and cached tokens, mean and p95 |
| Latency | Wall-clock p50 / p95 per task |
| Cost / execution | Mean USD per run, plus **cost per successful task** |
| Context retention | Component-eval recall after N context resets (L2), reported alongside L3 |

- Model APIs are not reliably seedable, so "seeds" are **independent trials**. At least 5 trials per (task, configuration) for published numbers.
- Comparisons between strategies or models use a **paired bootstrap over tasks**; differences are reported with CIs, not as bare winners.
- **Cross-language parity check:** for the same model and configuration, TS, Python and Rust completion rates must not differ significantly; a significant difference is a bug.

## 7. Reporting rules

1. Nothing is published without the suite version, matrix file, model IDs, dates, cost and raw trajectories.
2. Pending results are shown as pending; no placeholders, estimates or vendor-reported numbers.
3. Every table links to `npx harnesskit benchmark --suite <suite> --config <file>`, which reproduces it.
4. Failures are published too: a per-suite gallery of representative failed trajectories with a failure taxonomy.

## 8. Open decision: runner language

| Option | For | Against |
|---|---|---|
| Rust (inside the CLI) | One binary; same tool users already install | Slower iteration on statistics and reports |
| Python (separate `harnesskit-evals` package) | Rich data tooling (pandas/polars, plotting) | A second distribution channel |

**Proposal:** scheduler, sandboxing and protocol client in the Rust CLI; statistics and report generation in a small Python package invoked by the CLI. Results are plain JSONL/Parquet, so either side can be replaced.

## 9. Implementation status (2026-12-07)

The first runner is **TypeScript** (`ts/src/evals/`), not the Python or Rust option weighed in §8. The reasons:

- Today the only harnesses are the TypeScript reference implementations. A Rust or Python runner would have nothing to drive, because the protocol-level harness processes (01 §7) that a cross-language runner would talk to do not exist yet.
- Running in-process lets the runner reuse what the harness tests already rely on: scripted adapters, durable journals and the crash injection `crashAfterAppends`. That is what makes the sanity runs and the crash-at-every-position component eval possible without a live model.
- It adds no new dependencies: Node runs the `.ts` files directly, suites are JSON instead of YAML, and the statistics (Wilson CI, unbiased pass@k / pass^k) fit in about a hundred lines.

The result files are plain JSON, so the §8 decision remains open for the cross-language L3/L4 runner. A Rust or Python runner can take over without changing any result.

What exists: L2 component evals (8 evals on hand-labelled fixtures plus crash/resume at every journal position and every side effect), four L3 suites (`coding-tasks`, `triage-labelled`, `research-qa`, `orchestration-projects`) with `exec`, `match` and deterministic research-fact graders, oracle and null sanity runs, live-run plumbing (Anthropic adapter, cassettes, `--max-cost-usd`), and provenance on every result. Not built yet: the LLM judge and its calibration (§4), the L4 matrix and paired bootstrap, the scheduler and its rate limits, the resumable job store, the failure gallery, `coding-long`, and cross-language parity. No live-model numbers have been produced. See [`evals/README.md`](../../evals/README.md) and `evals/results/latest.json`.
