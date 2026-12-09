# 23 — Release evals: a plucked suite and a go/no-go gate

Status: **Built; tier A runs offline and in CI; tier B registered, not run** (2026-12-09) · Covers: `evals/release/` (`pluck.py`, `suite.json`, `criteria.json`, `gate.py`, `engine_loc.py`), `ts/src/evals/release/sanity.ts`, `evals/experiments/release-1-*-modal.json` · Builds on: doc 06 (evals), doc 18 (field report), doc 22 (gate policy)

HarnessKit goes to production only when this gate says GO. The question it answers is narrow:
**with the same model, do the harnesses do no harm and some good on tasks we have never tuned
on, reliably and at an acceptable cost, while every check we rely on still works?** It is not a
leaderboard. It does not run whole benchmarks: it plucks the tasks that carry the signal and pays
for those alone.

## 1. What good evals need (sources)

| Practice | Source | Where it lands here |
|---|---|---|
| Grade outcomes, not paths. Prefer code graders. Read transcripts. Run several trials, because outputs vary. | Anthropic, ["Demystifying evals for AI agents"](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) (2026) | Official graders only (exact match, gold files, hidden unit tests). 2 trials per task. Journals are kept for every trial |
| pass@k (can it?) differs from pass^k (does it every time?). Production needs pass^k. | Same | pass^2 is a release criterion; pass@2 is reported |
| Task validity (the task tests the capability) and outcome validity (a pass means success). Report what was excluded. | Zhu et al., [Agentic Benchmark Checklist](https://arxiv.org/abs/2507.02825) (NeurIPS 2025) | Grader sanity on every plucked task: the oracle must pass and the empty answer must fail. Benchmark exclusions are read from the adapters |
| A small curated subset estimates a large benchmark when it keeps the difficulty mix. Items that discriminate carry the signal. | Polo et al., [tinyBenchmarks](https://arxiv.org/abs/2402.14992) (2024); HAL's [SWE-bench Verified Mini](https://hal.cs.princeton.edu/swebench_verified_mini) | Stratified holdout, plus a dev slice of the tasks past runs disagreed on |
| Paired comparisons, clustered standard errors, and powering the eval before running it | Miller, ["Adding Error Bars to Evals"](https://arxiv.org/abs/2411.00640) (2024) | Paired by task, trials averaged within a task, bootstrap over tasks, margins sized to n |
| Static public tasks leak into training and into the harness design. Fresh tasks are cleaner. | [SWE-rebench](https://arxiv.org/abs/2505.20411) (2025); Epoch's SWE-bench Verified review | Holdout = tasks HarnessKit has never run. Polyglot is dev-only, because the adaptive design was shaped by its failures |

## 2. The suite: plucked, not whole

`python3 -I evals/release/pluck.py` writes `suite.json`. It is deterministic: a salted sha256
order within each stratum, using salt `hk-release-1`. It needs no model and no network.

| Harness | Benchmark (official grader) | Holdout | Stratified by | Dev slice |
|---|---|---|---|---|
| research | MuSiQue-Ans (exact match over the answer and its aliases) | 40 | hop count: 25 two-hop, 11 three-hop, 4 four-hop | 20 discriminative + 8 regression |
| triage | SWE-bench Lite, file localization (Acc@1) | 30 | repository, 12 of them | 20 + 8 |
| coding | ClassEval (hidden unittest suite) | 20 | class size: 13 small, 7 large | Polyglot Python, 8 + 1 |
| multi | ClassEval, disjoint from coding | 15 | class size: 10 small, 5 large | — |

- **Holdout.** These are tasks with no trial in any recorded round, valid or not. Only the holdout
  decides a release. It is spent once: after a release run, re-pluck with a new salt.
- **Dev.** These are recorded tasks:
  - discriminative: solved by some runs and not by others, with the closest to 50% first;
  - regression: solved by every run.

  They are for iterating on the harness between releases.
- **Validation of the split.** The engine's localization alone gets Acc@1 0.32 on the dev slice and
  0.60 on the holdout. The dev slice is harder, as a slice chosen for disagreement should be.

## 3. Tier A: offline, every commit (free)

| Check | Command | Criterion |
|---|---|---|
| Component regression | `node ts/src/evals/cli.ts check` | 19 component metrics are no worse than `evals/results/latest.json`, and the frozen test splits are unchanged |
| Grader sanity | `node ts/src/evals/release/sanity.ts` | On all 170 plucked tasks, holdout and dev, the oracle resolves and the empty answer does not |
| Suite freshness | `pluck.py --check` | `suite.json` is reproducible, and no holdout task appears in any other round |
| Engine localization floor | `python3 evals/release/engine_loc.py --slice both` | The context engine alone, with no model, ranks a gold file in its top 5 on at least 75% of the holdout triage tasks |
| Release logic | `python3 -m unittest discover -s evals/release` | Plucking is deterministic and disjoint. The gate's statistics are checked on a synthetic two-trial run |

CI runs everything except engine localization, which needs the repository tarballs.

Measured 2026-12-09:
- grader sanity: 170 of 170 tasks;
- engine localization, holdout: Acc@1 0.60, Acc@5 0.83, about 0.5 s per repository;
- engine localization, dev: Acc@1 0.32, Acc@5 0.68.

## 4. Tier B: the release runs (paid, once per release)

Four pre-registrations, `evals/experiments/release-1-{research,triage,coding,multi}-modal.json`:
- the holdout tasks (`task_selection.method: list`);
- plain loop vs. the adaptive recipe, with the same tools;
- the same open model as the 2026-12-08 round (Qwen3-Coder-30B-A3B on one Modal GPU), so the
  results compare with doc 18;
- 2 trials per task.

`python3 evals/release/gate.py` applies `criteria.json` and returns GO, NO-GO or INCOMPLETE:

| Criterion | Threshold | Why |
|---|---|---|
| Completeness | Every pre-registered trial is graded | A partial run cannot decide |
| Infrastructure errors | At most 2% of trials | A crash is not a result |
| No harm, per harness | Lower bound of the 90% interval on the resolve-rate delta ≥ −10 points | What 15–40 tasks can resolve |
| No harm, pooled | Lower bound of the 90% interval ≥ −5 points, task-weighted over about 105 tasks | The tighter guarantee comes from pooling |
| Lift, pooled | Point estimate ≥ 0 | The harness must not be worse on average |
| Reliability | pass^2 harnessed ≥ pass^2 bare − 10 points | Production repeats tasks |
| Runs ended failed | At most 5% of harnessed trials | Doc 22: a check must never turn a result into a refusal |
| Hard-check false rejections | At most 10%, replayed against the grader (`evals/gates/replay.py`) | A blocking check must be objective |
| Support calibration | Warn if unverified results resolve more often than verified ones | The support label must mean something |
| Token ratio | Warn above 1.5×, fail above 2.5× | Quality first, cost reported (user priority) |

**How the statistics work.** The unit is the task. Within a task, the two trials are averaged
before comparing, because trials of one task are not independent. Intervals come from a bootstrap
over tasks (B = 10,000, fixed seed).

**Why the margins are what they are.** With about 25% discordant tasks, 40 paired tasks give an
interval of roughly ±15 points, and the pooled 105 give roughly ±9. The gate therefore tests for
**no harm within a margin**, plus a non-negative pooled lift. The registered per-harness McNemar
tests are reported, but the gate does not require them to be significant. A significant lift per
harness would need several hundred tasks per harness.

**Dry run.** `gate.py --skip-components --map research=lift-musique-ans-adaptive-modal,...` runs
the same logic on the 2026-12-08 rounds. It returns **NO-GO**, for two reasons:
- before doc 22 every check blocked, and 34 of 62 blocking rejections were of right work;
- 1 of 7 coding trials ended failed.

The no-harm and pooled-lift criteria pass on that round: pooled delta +4.7 points, 90% interval
−1.0 to +10.4. Those rounds had one trial, so reliability shows as "missing".

## 5. Running a release

```bash
python3 -I evals/release/pluck.py --check
python3 evals/release/engine_loc.py --slice both --out evals/release/results/engine-loc.json
~/.hk-modal/run.sh deploy && ~/.hk-modal/run.sh launch release-1-research-modal release-1-triage-modal release-1-coding-modal release-1-multi-modal --shards 8
~/.hk-modal/run.sh merge  release-1-research-modal release-1-triage-modal release-1-coding-modal release-1-multi-modal
~/.hk-modal/run.sh fetch  release-1-research-modal release-1-triage-modal release-1-coding-modal release-1-multi-modal
python3 evals/release/gate.py --out evals/release/results/gate-release-1
```

**Cost.** 105 tasks × 2 arms × 2 trials = 420 trials. The 2026-12-08 round ran about 470 trials
for most of a $30 credit, so a release run costs about $20–30 of Modal GPU time.

## 6. Not covered yet

- **Host mode.** Claude Code or Codex with the HarnessKit MCP server: the CLI agents' harnessed path
  exists, but runs need those agents' own accounts.
- **Memory across tasks.** Every benchmark task starts cold. The repeated-repository eval (doc 21 §9)
  is the right test.
- **Model-written graders** for open-ended research quality. Every grader here is code. Exact match
  is strict, so a right but differently phrased answer fails both arms alike.
- **A second model.** The gate is per model. Production on another model needs its own run.
