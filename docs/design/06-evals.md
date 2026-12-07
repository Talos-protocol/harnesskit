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
- Comparisons between conditions, strategies or models are **paired by task**: McNemar's exact test on paired pass/fail plus a **paired bootstrap over tasks** for the delta (§9.3). Differences are reported with CIs, not as bare winners.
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


## 9. Harness lift: the headline measurement

HarnessKit is becoming a harness that any agent plugs into, so the number that matters is **lift**: the same agent and model, with vs. without the harness, on public benchmarks graded by their official graders. L1–L4 above still exist; this section says how the headline is produced.

### 9.1 Experiment model

```
experiment = benchmark (task set + OFFICIAL grader, never reimplemented)
           × agents under test, each with conditions
               bare        the agent alone
               harnessed   the agent + a HarnessKit recipe
               ablation:*  harnessed with one component off (no-gates | no-guards | no-phases)
           × models × trials (seeds label independent trials)
```

Agents sit behind one `AgentRunner` interface (`ts/src/evals/lift/`):

- **Embedded loop.** `bare` is `runLoop` with the recipe's own tools and no phases, gates or guards; `harnessed` is the recipe.
- **Headless CLIs** (`codex exec --json`, `claude -p`, `agy -p`). `bare` is the CLI alone in the task workspace; `harnessed` is the same CLI with the HarnessKit MCP server.

Until the MCP server and the recipe's ablation switches exist, those cells fail fast with the reason rather than running something else under their name.

### 9.2 Pre-registration

An experiment file (`evals/experiments/<id>.json`) declares the following before anything runs:

- hypotheses: direction, test, α, and whether each is confirmatory;
- the primary metric and its exact definition, and the secondary metrics;
- the sample size with a power or justification note;
- the task selection: a salted sha256 order;
- the analysis: tests, bootstrap parameters, multiple-comparison correction, exclusions, missing-data handling and the stopping rule;
- the budget.

At the first recorded trial the runner writes a lock with the sha256 of the canonical JSON of those fields. Afterwards it refuses to run, record, grade or analyse if they change. A changed design is a new experiment id. Only `status` and `notes` may change.

### 9.3 Paired statistics

- **Unit of pairing: the task.** Every task runs under every condition with the same model.
- **Primary test:** McNemar's exact test on trial-matched pass/fail pairs, two-sided or one-sided as registered. The discordant counts are always reported.
- **Effect size:** a paired bootstrap over tasks (percentile CI, seeded, default B = 10,000) of the resolve-rate delta, and the same for cost, token and wall-time deltas. Trials stay inside their task. Unknown costs are excluded from cost metrics only, never imputed.
- **Multiplicity:** Holm across the confirmatory family. Exploratory results are labelled and left unadjusted.
- **Verdicts:** `supported`, `not supported` or `insufficient data`. An incomplete run is labelled INCOMPLETE.

### 9.4 Harness-specific metrics

- **Guarantee violations**, measured identically in bare and harnessed runs from artifacts:
  - tests tampered;
  - non-test code modified in a test-writing task;
  - ungrounded numbers;
  - unverifiable quotes.
- **Gate blocks and catches**, from `verify.result` journal events. A **false block** (a rejected candidate the official grader would accept) needs the blocked candidate graded on its own. That is not built and is reported as `null`, never inferred.
- **Overhead:** harnessed/bare ratios of cost and latency, and the cost per additional resolved task.

### 9.5 Held-out discipline for components (L2)

L2 fixtures have a `dev` split and a frozen `test` split:

- `dev` holds the original hand-labelled cases. The fixes were developed against them, so dev numbers are train-set numbers.
- `test` is built from public data where possible (VitaminC for claim support, GitBugs for duplicates) or from documented deterministic generators and independent oracles. It was frozen with sha256 in `evals/components/FROZEN.md` before any component ran on it.

The loader refuses a modified test file. Reports lead with test and show dev beside it. A component is never tuned on a test failure: the behaviour is reproduced on dev first.

### 9.6 CI

- **Every PR:** all L2 components on both splits, plus crash/resume at every 5th crash point. Any metric below the committed `latest.json` fails the build.
- **Nightly:** the full sweep (every crash point), the L3 grader sanity runs, and a check that the generators still reproduce the frozen test files.

No model-backed run is in CI.

## 10. Implementation status (2026-12-07)

The runner is **TypeScript** (`ts/src/evals/`), not the Python or Rust option weighed in §8:

- The harnesses are TypeScript.
- Running in-process reuses scripted adapters, durable journals and crash injection.
- Results are plain JSON, so the §8 decision stays open for a cross-language runner.

| Area | State |
|---|---|
| L2 components | 9 evals (`research.quote_verifier` was split into `quote_fidelity` and `claim_support`). Dev and frozen test splits, regression gate in CI, nightly full sweep. |
| L3 suites | 4 suites with exec, match and research-fact graders. Oracle/null sanity runs nightly. No live-model numbers. |
| Lift framework | Built: experiments, pre-registration lock, paired statistics, guarantee/gate/overhead metrics, provenance, `latest.json` export, CLI (`lift validate\|plan\|run\|grade\|analyze`). |
| Agents | Embedded loop (bare and harnessed; needs a model adapter for the provider). Codex, Claude and Antigravity CLIs: bare built, harnessed stubbed until the MCP server exists. Ablations stubbed until the recipe API exposes switches. |
| Public benchmarks | SWT-bench Lite: official harness in a uv venv, Docker grading, gold-patch oracle sanity. BrowseComp-Plus: official BM25 index and searcher, official evaluator (needs a judge key or a GPU), retrieval wiring sanity. |
| First experiment | `lift-swtbench-lite-pilot`: registered, not run. |
| Not built | MCP server; ablation switches; non-Anthropic adapters for the embedded loop; graded false-block classification; the entailment judge for claim support; the judge calibration of §4; the L4 matrix scheduler; cross-language parity. |

See [`evals/README.md`](../../evals/README.md) and `evals/results/latest.json` for numbers.
