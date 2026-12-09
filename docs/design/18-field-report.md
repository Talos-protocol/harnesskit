# 18 — Field report: building and measuring the harness

Status: **Report** (2026-12-08; loop v2 lab in doc 19) · Covers: docs 15–17, `evals/experiments/`, `evals/kaggle/`, `evals/modal/`

What we built, how we tested it, what the data says, and what we learned.
Every number below comes from a file in `evals/experiments/results/`; the
file is named next to each table. Runs that were not measurements are kept
under `results/invalid-*` with a note saying why.

## 1. Summary

- HarnessKit is a kernel (phases, gates, guards, a durable journal) plus
  recipes for coding, triage, research and multi-task work. It runs embedded
  (it drives the model loop itself) or as a service that a host agent calls.
- The first recipes were five-phase pipelines. On public benchmarks with a
  model they were not built on, the pipeline was **worse than a plain tool
  loop and five times the cost** (section 4.2).
- We redesigned around outcome checks in one conversation (the "adaptive"
  strategy, doc 17) and re-measured on an open model. The adaptive harness is
  **ahead of the plain loop on every benchmark, but no difference is
  statistically significant** (section 4.3). It is cheaper and faster than the
  plain loop on research, and costlier on triage and coding.
- The claim "the harness improves quality" is therefore **not yet shown**.
  The claim "the adaptive design fixed the pipeline's regression" is supported
  by the direction of every comparison, across two models, but they are
  different models, so it is not a controlled result.

## 2. What was built

| Part | Where | What it does |
|---|---|---|
| Kernel | `ts/src/kernel/` | `defineHarness`, sessions, phases, gates, guards, JSONL journal, embedded driver, service mode (`hk_*` tools over MCP) |
| Recipes | `ts/src/recipes/{coding,triage,research,multi}` | Pipeline strategy (default) and adaptive strategy (opt-in) |
| Parallel candidates | `recipes/coding/candidates.ts` | Three attempts in git worktrees; the code that passes the most of every attempt's tests wins (after CodeT) |
| Loop assists | `kernel/drivers/embedded.ts`, `runtime/loop.ts` | Repeated-call stop at three, step-budget warning, reasoning effort by step type, submit nudge, payload repair and schema validation |
| Per-model notes | `skills/models/*.md` | Wording for one model family, kept out of the shared core |
| Lift experiments | `ts/src/evals/lift/` | Pre-registered plain-loop vs harness comparisons: locked at first result, McNemar exact test and paired bootstrap, shards and merge |
| Public benchmarks | `ts/src/evals/external/public-bench.ts` | Aider Polyglot Python (34), SWE-bench Lite file localization (300), MuSiQue-Ans (200 sampled), ClassEval (85) |
| Optimize loop | `ts/src/evals/optimize/` | One change per iteration, scored on a development split, promoted above a margin, leakage checks. Built and unit-tested; **never run on a real benchmark** |
| Runners | `evals/kaggle/`, `evals/modal/` | Kaggle Benchmarks task runner (hosted models); Modal (vLLM serving an open model, CPU shards) |

## 3. Method

Each experiment is a JSON pre-registration in `evals/experiments/`: benchmark,
task selection, model, conditions, hypotheses and tests. The same model runs
each task twice: `bare` (a plain tool loop with the same tools) and
`harnessed`. The unit of comparison is the task; the test is McNemar's exact
test on tasks one arm solved and the other did not, with a paired-bootstrap
interval on the difference. Grading uses each benchmark's own criterion
(hidden tests, exact match, gold file).

No model API keys of our own were used: runs went through a local Claude Code
install, Kaggle's hosted model proxy, and a self-hosted open model on Modal.

## 4. Experiments and data

### 4.1 Pilot: internal coding tasks, Claude Code (complete)

`results/lift-coding-tasks-claude-code/` · Claude Opus 5.5 · 16 tasks

| Arm | Solved | Cost per task | Time per task |
|---|---|---|---|
| Plain | 16 of 16 | $0.08 | 12 s |
| Harness (pipeline) | 16 of 16 | $0.42 | 54 s |

The tasks were too easy to separate the arms: a ceiling, and a 5x cost. This
is why we moved to public benchmarks.

### 4.2 Pipeline strategy on public benchmarks, Gemini 3 Flash via Kaggle (partial)

`results/lift-musique-ans-kaggle/`, `results/lift-aider-polyglot-python-kaggle/`
· stopped by Kaggle's $10 daily quota

| Benchmark | Paired tasks | Plain | Pipeline | Cost per task | Time per task |
|---|---|---|---|---|---|
| MuSiQue-Ans, exact match | 20 | 14 | 6 | $0.08 → $0.11 | 59 s → 102 s |
| Aider Polyglot Python | 10 | 8 | 6 | $0.06 → $0.33 | 58 s → 270 s |

MuSiQue: the pipeline lost 9 questions the plain loop got and won 1
(McNemar p = 0.02). Re-scoring the same answers with citation markers removed
gives 13 of 20, so about half the loss was output format, not reasoning.

Reading the journals of these runs:

- On Polyglot, the intake, localize and review phases were 58% of the cost and
  changed no outcome. The tasks are single-file.
- 7 of 22 reviews were thrown away by our own evidence gate.
- Two wrong solutions passed every gate. The gates checked that steps
  happened, not that the result was right.
- On MuSiQue, three misses were refusals to answer and three were answers in a
  longer form than the benchmark accepts.

### 4.3 Adaptive strategy, Qwen3-Coder 30B on Modal (partial, scaled down)

`results/lift-*-adaptive-modal/`, `results/lift-aider-polyglot-python-candidates-modal/`
· vLLM on one A100-80GB · commit `210e56d`

| Benchmark | Paired tasks | Plain | Harness | Difference (95% interval) | Only plain / only harness | p |
|---|---|---|---|---|---|---|
| MuSiQue-Ans, exact match | 132 | 60 of 139 (43.2%) | 61 of 132 (46.2%) | +3.0 pts (−4.5 to +10.6) | 11 / 15 | 0.56 |
| SWE-bench Lite, right file (Acc@1) | 56 | 43 of 61 (70.5%) | 43 of 56 (76.8%) | +7.1 pts (−7.1 to +21.4) | 7 / 11 | 0.48 |
| Polyglot Python, adaptive | 4 | 2 of 13 | 4 of 7 | too few | 0 / 2 | — |
| Polyglot Python, 3 candidates | 5 | 1 of 10 | 3 of 5 | too few | 0 / 2 | — |

Mean tokens per task (plain → harness): research 131k → 50k; triage 157k →
280k; coding adaptive 210k → 370k; coding with candidates 182k → 1.19M.

The harness's own check rejected a submission 18 times in research (12 runs
then ended failed), 36 times in triage (7 failed) and 10 times in each coding
experiment. How many of those rejected results were actually correct has not
been counted. In the smoke test one coding run was failed by its own gate
after four rejections while its solution passed the benchmark's hidden tests.

Limits of this round:

1. **Incomplete.** Planned: 200 questions, 100 issues, 34 exercises × 2. The
   run was cut to fit a $30 credit; coding was stopped after about 100 minutes.
2. **The task subset is whatever the shards reached first**, not a registered
   sample.
3. **Wall times are not usable.** 34 shards overloaded the single GPU; a plain
   research question took 30 s in the smoke test and about 8 minutes here.
   Token counts are the reliable cost measure.
4. **Development overlap.** The adaptive design was made after reading 4.2's
   failures on MuSiQue and Polyglot. SWE-bench Lite localization is the only
   benchmark here the design did not see. A few smoke-test tasks are included.
5. **One model, one trial per task.**
6. **A reporting bug**: the analysis marks "harness takes at most 1.5x the
   plain loop's time" as supported for triage, where the measured ratio is
   about 2x. Unresolved; ignore the H4 verdicts.

### 4.4 Runs that were not measurements

| Record | What went wrong |
|---|---|
| `invalid-lift-coding-tasks-claude-code-run1` | The runner deleted the checkout before grading: 0 of 32, all "no tree to grade" |
| `invalid-lift-musique-ans-kaggle-run1`, `invalid-lift-aider-polyglot-python-kaggle-run1` | Plain arm: HTTP 400, `shell_run` declared twice. Harness arm: skills told the model to call service-mode tools that do not exist in embedded mode |
| `invalid-modal-smoke1` | Research crashed on a list sent as a quoted string; triage failed a run on a soft claim |

## 5. Learnings

**About harness design**

1. **A pipeline of phases is a cost, not a default.** Each phase re-reads the
   task in a fresh context. On tasks a model can do in one pass, phases added
   cost and lost accuracy (4.2).
2. **Check outcomes, not process.** Gates that confirm a step happened let
   wrong answers through and block right ones. Run the tests, re-read the
   quote, resolve the path.
3. **A check must never replace a result with a refusal.** Withheld answers
   score zero. Lower the stated support instead.
4. **Output format is part of correctness.** Half of the research loss in 4.2
   was citation markers in an exact-match answer. Deterministic code should
   land the result in the expected shape.
5. **Model-written checks are unreliable judges.** The adaptive gates still
   reject good work when the model's own tests are wrong (4.3). This is the
   largest open defect.
6. **Test on a model you did not build on.** Every invalid run in 4.4 passed
   our own test suite and failed on the first other model: duplicate tool
   declarations, service-mode wording, loosely typed tool arguments.
7. **Where the harness saves tokens, it is by stopping.** Research got cheaper
   because the harness ends the conversation once an answer is supported; the
   plain loop keeps searching.

**About running evaluations**

8. **Easy tasks tell you nothing** (4.1). Use benchmarks where the plain loop
   fails often.
9. **Smoke-test with a few trials before every round.** Both smoke tests paid
   for themselves many times over.
10. **Keep invalid runs, labelled.** They are the record of what the harness
    could not handle.
11. **Do not oversubscribe a single GPU.** Throughput did not rise with 34
    clients; latency did, and the time data was lost.
12. **Reserved CPU cost as much as the GPU.** 34 two-core containers that
    mostly wait cost about as much per hour as the A100.
13. **Measure spend from the billing report, not an estimate.** The projection
    for this round was low by a factor of two to three.

## 6. Cost of the work

| Where | Spend | Note |
|---|---|---|
| Kaggle model proxy | about $9.96 | One day's quota; two partial experiments |
| Modal | $19.68 | Image builds, two smoke tests, one scaled-down round |

## 7. Not done

- A complete, registered round: coding has 4 and 5 paired tasks.
- ClassEval (multi-task recipe): registered on Kaggle, not run.
- Adaptive strategy on a second model; adaptive vs pipeline on the same model.
- ~~Counting how many gate rejections were false, and fixing the gate.~~ Done in doc 22: 70 of 172
  rejections were of right work, and the gate policy now separates hard, soft and inconclusive results.
- A real run of the optimize loop.
- Escalation into heavier phases; candidates for research and triage (doc 17 §4).

## 8. Reproduce

```
node ts/src/evals/cli.ts lift analyze evals/experiments/<id>.json      # re-run the analysis on recorded trials
uvx --from modal python evals/modal/run.py deploy|launch|status|merge|fetch|stop
python evals/kaggle/kbench.py ...                                      # Kaggle Benchmarks task runner
```

## 9. Sources

- Kapoor et al., *AI Agents That Matter*, arXiv 2407.01502
- mini-swe-agent, github.com/SWE-agent/mini-swe-agent
- Anthropic, *Building effective agents*; *Harness design for long-running application development*
- LangChain, *Improving Deep Agents with harness engineering* (2026)
- KRAFTON, Terminus-KIRA, github.com/krafton-ai/KIRA
- Lee et al., *Meta-Harness*, arXiv 2603.28052
- J. Niklaus, *Don't Train the Model, Evolve the Harness* (2026), huggingface.co/spaces/joelniklaus/harness-optimization
- Chen et al., *CodeT: Code Generation with Generated Tests*, arXiv 2207.10397
- Xia et al., *Agentless*, arXiv 2407.01489
- *Harness Engineering: Anatomy, Architecture, and Evolution of Coding Agents*, arXiv 2609.00006
- Benchmarks: Aider Polyglot (github.com/Aider-AI/polyglot-benchmark), SWE-bench Lite (Jimenez et al., arXiv 2310.06770), MuSiQue (Trivedi et al., arXiv 2108.00573), ClassEval (Du et al., arXiv 2308.01861)
