# 17 — Adaptive harness: outcome checks, a fast path, and a loop that improves the harness

Status: **Built, not yet measured** (evals are the last step) · Owner: platform · Depends on: 15 (kernel), 16 (platform packages)

## 1. Why

The first public-benchmark runs (Gemini 3 Flash, 2026-12-08, partial) compared
the same model in a plain tool loop ("bare") with the five-phase recipes
("pipeline"):

| Benchmark | Paired tasks | Bare | Pipeline | Cost per task | Time per task |
|---|---|---|---|---|---|
| Aider Polyglot Python | 10 | 8 | 6 | $0.06 → $0.34 | 56 s → 270 s |
| MuSiQue-Ans (exact match) | 20 | 14 | 6 (13 with citation markers removed) | $0.08 → $0.11 | — |

Reading the journals: on Polyglot, intake, localize and review were 58% of the
cost and changed no outcome (single-file tasks; 7 of 22 reviews were discarded
by our own evidence gate; two wrong solutions passed every gate). On MuSiQue
three misses were refusals to answer and three were answers in a longer form
than asked. Our gates checked process, not results. Both first runs were also
invalid for reasons a single-model test suite never showed: skills named
host-mode tools that do not exist in embedded mode, and a duplicate tool
declaration one provider rejects.

Published work points the same way:

- Simple loops are strong baselines: a ~100-line bash agent scores above 74% on
  SWE-bench Verified (mini-swe-agent); simple retry baselines beat complex
  agents at lower cost (Kapoor et al., *AI Agents That Matter*, 2024);
  "find the simplest solution, add complexity only when needed" (Anthropic,
  *Building effective agents*).
- The harness still matters when it uses the right levers: +13.7 points on
  Terminal-Bench from self-verification, time-budget warnings and spending
  reasoning on planning (LangChain, 2026); native tool calling, capped tool
  output and a completion check (Terminus-KIRA).
- Deterministic code beats prompt edits and transfers across model families;
  prompt playbooks are model-specific and can hurt another family (Niklaus,
  *Don't Train the Model, Evolve the Harness*, 2026: 63.4% → 80.1% held-out
  with a frozen model; five of the top six harnesses were code).
- Selecting among candidates by test agreement works: CodeT's dual execution
  agreement took HumanEval from 47.0% to 65.8%.
- Agents repeat identical calls; production harnesses stop at three
  (source-code study of eleven coding agents, arXiv 2609.00006).
- Agents overrate their own work; judging belongs to something independent
  (Anthropic, *Harness design for long-running application development*).

Priorities (owner, 2026-12-08): quality and speed first; cost is secondary.

## 2. Principles

1. **One conversation by default.** Phases are a cost: a fresh context re-reads
   the repository and loses the prompt cache. Split only where isolation buys
   something (parallel candidates, independent tasks).
2. **Check outcomes in code.** A gate runs the tests, re-reads the quote,
   resolves the path, executes the reproduction. No model judges a model.
3. **Escalate on evidence.** More process is entered when a check fails, never
   by default. Failures return into the same conversation with their output.
4. **Never withhold a result.** A check that cannot be satisfied lowers the
   stated support; it does not replace the answer with a refusal.
5. **Land the output.** Deterministic code puts the result where and how it is
   expected (a short answer without markers, the winner's files in the tree).
6. **Model-neutral core, per-model wording.** Gates, guards, tools, repairs
   and budgets are code shared by every model. Wording that helps one family
   lives in that family's notes.
7. **Spend where it buys quality or time.** Parallel candidates and reasoning
   on planning steps; not sequential ceremony.
8. **Change the harness by measurement.** One mechanism at a time, scored on a
   development split over several trials, promoted above a margin, reported on
   a split the loop never read.

## 3. What is built

### 3.1 Adaptive strategies (`strategy: "adaptive"`, opt-in per run)

| Recipe | The one conversation | What code checks at submit |
|---|---|---|
| coding (`solve`) | read, write tests for every stated requirement, change, run | a real diff; each listed requirement names a test that exists; mapped tests, suite and lint pass; then finalize (suite, no debug probes) |
| research (`answer`) | search, read, follow hops, answer | the answer is non-empty; every quote re-verified against the source; unverified quotes go back once, then the answer is accepted with `answer_support` (verified / partial / unverified); short `answer` field cleaned of markers |
| triage (`investigate`) | duplicates, code, cheap reproduction, production data when recorded | a duplicate names a tracker issue; root-cause locations exist; a claimed reproduction is run and must fail; impact numbers trace to recorded queries; then the same `act` phase as the pipeline |
| multi | supervisor plans with a repository map, one task when the goal is one change | unchanged DAG checks; task agents run the adaptive coding strategy |

The pipeline strategies remain the default until the adaptive ones are
measured (section 5).

### 3.2 Parallel candidates (`recipes/coding/candidates.ts`)

N adaptive runs at once in git worktrees; every candidate's tests run against
every candidate's code; the code passing the most candidates' tests wins
(ties: fewer attempts, then order) and is applied together with the other
candidates' tests it passes. Wall time is one run's; cost is N runs'.

### 3.3 Model-neutral core (kernel)

- **Loop assists** (`runtime/loop.ts`, `HarnessSpec.loop`): the third identical
  consecutive call is not run; tool results warn when three steps remain and
  name the submit tool; reasoning effort is `plan` on the first step and after
  a failure, `routine` elsewhere. All deterministic given the history, so
  replay sends identical requests.
- **Submit nudge**: a phase whose model stops or runs out of steps without
  submitting gets up to two submit-only steps before it fails.
- **Embedded skill text**: host-mode `hk_*` wording is rewritten to the phase's
  own tools.
- **Tool-call repair** (`adapters/openai-compatible.ts`): fenced, trailing-comma,
  truncated or doubled JSON arguments are repaired when unambiguous.
- **Effort fallback**: a scheduled effort is clamped to what the endpoint
  accepts; a 400 on `reasoning_effort` is retried once without it.
- **Duplicate tool names** are refused before any model call.

### 3.4 Per-model notes (`skills/models/<family>.md`)

`claude`, `gemini`, `gpt`, `open`. Appended to phase instructions only for that
family and only when the harness sets `modelNotes`. Under 20 lines each; a note
earns its place by a measured gain on a development split.

### 3.5 The optimize loop (`evals/optimize/`, `evals optimize <config.json>`)

Proposer (any coding-agent CLI) and scaffold (plain code), after Niklaus (2026)
and Meta-Harness:

- each candidate is a git branch forked from the frontier branch: an exact copy
  plus one mechanism; accepted mechanisms compound;
- the scaffold takes what changed from git, never from the proposer; rejects
  changes outside the allowed paths, any mention of a held-out task (leakage)
  or a development task (task-specific hint), and a failing test suite, all
  before a model is called;
- objective = pass rate in points − 0.25 per million tokens per task − 0.2 per
  minute per task; promotion needs +1 point over the incumbent, re-scored from
  its raw metrics under the current weights; three trials by default;
- the proposer sees the lineage and the ideas that were not promoted, and the
  full trajectories of earlier candidates;
- resumable; proposer and evaluator are command templates, so the evaluation
  can run on Modal.

Protocol the proposer follows: `ts/src/evals/optimize/PROPOSER.md`. Example
configuration with a dev / held-out split: `evals/optimize/polyglot.example.json`.

## 4. Not built

- Escalation from the adaptive strategy into heavier phases (a spec test or a
  localization step after repeated gate failures). Today repeated failures get
  the failing output and, with candidates, a different attempt wins.
- Candidates for research, triage and multi (answer voting; hypothesis voting).
- Learned compaction timing; compaction is the existing fixed policy.
- A population of harnesses in the optimize loop (one compounding frontier only).
- A causal replay step (re-run a deterministic fix over stored transcripts)
  before a full evaluation; the journals support it, the scaffold does not use it yet.

## 5. Evaluation plan (last step, on Modal)

Registered and ready: `lift-aider-polyglot-python-adaptive-kaggle`,
`lift-musique-ans-adaptive-kaggle` (bare vs adaptive). To register before
running: bare vs `coding:candidates3`; triage and multi adaptive on SWE-bench
Lite localization and ClassEval; a cheaper model with the harness against a
stronger model alone. The adaptive strategies were designed after reading
day-1 failures on Polyglot and MuSiQue, so those two act as their development
set; SWE-bench Lite localization and ClassEval are the untouched check. The
default strategy flips to adaptive only for a recipe whose adaptive strategy
is at least as accurate as bare and the pipeline on a held-out split.

## 6. Sources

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
- OpenAI, *Harness engineering* (2026)
