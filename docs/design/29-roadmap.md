# 29. The plan: a general harness that improves itself

Status: plan, with phases 1 and 2 built (2026-12-10); phase 2's gate measured in round 5: accuracy
met, cost missed (§3). Builds on doc 27 (one
engine), doc 28 (the conductor). Background: the "Agent harness landscape" and "Self-improving
harness plan" documents.

## 1. Where we are

Measured on 74 public-benchmark tasks (rounds 2 to 4, pre-registered):

| | Resolved | Cost a task |
|---|---|---|
| Haiku alone | 47 | $0.007 |
| Opus alone | 60 | $0.149 |
| Fixed ladder (round 3) | 61 | $0.145 |
| Conductor after a warm-up (round 4) | 61 | $0.114 |

Research and triage: the conductor matched or nearly matched the fixed ladder at 31 to 41% of its
cost. Coding: 20 of 20 at $0.291, 1.9 times Opus, from mislabeled code attempts and a 1.8 times
cost overhead per model inside the harness (both fixed in phase 1).

## 2. Principles

1. **Evidence decides.** Results are checked against what proves them; learning uses labels from
   evidence or from the person, never a model's say-so alone.
2. **The domain lives in the spec.** The engine learns from kinds of task, attempts, evidence,
   labels and costs; tools, proofs, comparisons and landing belong to the harness spec, so coding,
   support, video and games share the conductor, the improvement loop and demand learning.
3. **On demand over always on.** Skills, scripts and hooks load when needed; always-on text is
   paid for on every call and needs a person to add.
4. **Every change is tried before it stays,** on real tasks, against the current version, with
   cost counted; nothing is re-run just to test it.
5. **Count what a gain costs.** Every adoption and every round compares against a baseline with the
   same budget.
6. **Every part ships with its ablation** in a pre-registered round.

## 3. Phases

Each phase ends at a gate measured in a pre-registered round. Costs are estimates from round 4's
prices.

### Phase 1: a trustworthy conductor (built; gate pending)

| Change | Where |
|---|---|
| Code attempts labeled by how much the next model rewrote (kept: right; half or more rewritten: wrong; between: no label) | `conductor::label_with`, `ladder::change_lines` |
| The second run of the agreement check one effort level up and told to work it out afresh | `ladder::effort_up` |
| Lean tiers: tools declared up front (`ENABLE_TOOL_SEARCH=false`), the task given to the MCP server (`--task-file`), higher tiers told the run is started | `ladder::climb`, `prompt_for` |

Gate: the coding rerun (about $6) solves as many as Opus for no more than Opus's cost.

### Phase 2: general, cheaper, safer

Built (wave A):

| Change | Where |
|---|---|
| Checks a spec marks `"proof": true` prove a result: strong evidence without a review | `spec::CommandCheck.proof`, `Harness.proof`, `result.json proof_checks`, `ladder::evidence` |
| A spec `"fingerprint"` command says when two results are the same | `spec::LadderHooks::fingerprint` |
| `"irreversible": true`: tiers draft (`HK_DEFER_LAND`), no second run or audit, the accepted result lands once | `spec::LadderHooks::land`, `launch::assemble`, `ladder::climb` |
| `[models] minute`: waiting priced into every decision | `ModelsSection.minute`, `Conductor::with_minute` |
| `consult`: a cheap session asks the strongest model for advice and keeps the task (2 a task) | `mcp.rs`, `consults.json`, `ladder::Consult` |
| Claims inform by default (re-read, keep both changes) and are released when a result is accepted | `board::heads_up`, `policy::Claims`, `mcp.rs` |

Built (wave B):

| Change | Where |
|---|---|
| Retry with advice: after a failure the conductor may give the same model one more try, with the reviewer's reasons or the strongest model's advice, when its record says that beats moving up (CodeRescue's reflect-before-escalating); once per tier, only after three ladders of a kind | `Conductor::after_fail_with`, `FailAction::Retry`, `Exp.retry`, `ladder::ADVISOR` |
| Labels judge an attempt by the next stronger model or a later proven attempt, never by a same-model retry | `conductor::label_with` |
| Tools report costs other than tokens (`{"usd": …}` lines in `$HK_COST_FILE`), counted in each attempt and in `by_model.tools` | `ladder::read_tool_costs` |
| Shadow mode: `run --shadow` drafts beside a person and never lands; `harnesskit models truth <ladder> <file>` labels every attempt against what the person did | `LadderOptions.shadow`, `Board::label_by_truth` |
| Every conductor decision is logged with its inputs; `harnesskit runs replay <ladder>` re-derives them from the record as it stood, with the same seed | `Conductor.log`, `Conductor::replay`, `Board::experience_before` |
| The brief's size per run (`brief_chars` in `result.json`, per provider in the journal) | `hk-kernel` service |
| Sandboxed tiers: tiers act only through the harness's tools (sandboxed shell, checked edits; Claude Code's Bash, Edit, Write and web tools off) | `[models] tier_tools`, `ladder::with_disallowed` |
| A slow test suite no longer holds the agent up: a quick suite (10 s) runs in place so the brief can name failing tests; a slower one is baselined in the background on a git worktree snapshot (untracked files copied, dependencies linked), and the regression check waits for it | `testing::Baseline`, `presets::solve` |

Left for later: a network allowlist for tier sandboxes (today: no network at all), and the conductor learning when the agent's own `consult` calls pay.

Gate: all 74 tasks at Opus's accuracy for at most 60% of its cost, over 3 runs (about $25).

Result (round 5, 2026-12-10, `engine5-summary.json`): not passed. Accuracy met (59.3 against 60,
−0.9 points, interval −7.7 to +5.9); cost $0.103 a task against the $0.0895 limit (31% under
Opus). Research 20 of 30 (Opus 17), triage 21.7 of 24 at $0.034, coding 17.7 of 20 at Opus's
price (−11.7 points). Next: no start above Haiku without five labels there, whole-chain cost
against starting at Opus, less exploration once a kind has a record, and a `value = 5` round.

### Phase 3: plans and workflows learn

| Change | Where it lives |
|---|---|
| Record each run's plan (the agent's plan tool or todo list) and its tool sequence in the journal | `hk-kernel` journal events |
| Plan templates per kind of task, distilled from accepted runs by a strong model, adapted per task by the cheap one; kept or retired by their record (plan caching) | `.harness/skills/plan-<kind>/` |
| Per-kind settings the conductor uses: value of a right result, checks allowed, latency budget | `[models.kinds.<kind>]` |
| The team planner starts from the templates | `team.rs` |

Gate: 30% fewer planning turns on a task stream, accuracy no lower than the frozen harness (about $15).

### Phase 4: `harnesskit improve`

| Step | How |
|---|---|
| Diagnose by code | Scan journals and experience: the same check failing in 3 or more runs, similar tasks with different outcomes, repeated shell sequences, repeated corrections |
| Propose | A strong model in a short tool-less session gets the cited evidence and writes one edit in the cheapest form (skill, then script, check, hook, always-on text last), scoped to any task or to this project |
| Trial | The edit becomes a variant (`.harness/variants/<id>/`, overlaid per session); the conductor splits matching tasks between current and candidate by Thompson sampling; experience rows carry the variant |
| Keep or retire | By value (right results minus cost) with confidence; kept edits are committed with an `EXPERIENCE.md` entry; always-on text, hooks and blocking checks wait in `harnesskit improve --review` |
| Library | `.harness/library/`: kept and retired edits with their evidence, read by the next proposal |

Gate: beats the frozen harness and a budget-matched plain agent on a held-out stream (about $40).

### Phase 5: the person's demands

| Signal | Captured by | Becomes |
|---|---|---|
| Requests | the native `prompt` hook | demand per kind: frequent kinds get plans and skills first |
| Corrections | the `prompt` hook, rewritten as one atomic rule with its scope | a check (informs, blocks after one confirmation) or a hook |
| Edits after acceptance | git: the person's later changes to agent-written lines | a preference note, recalled near the same files and kind |
| Ratings, rejections, reverts | `harnesskit models rate`, reverted commits, repeated asks | true labels for the record |
| Definition of done | commands run after the agent finishes | a done-check per kind |

Everything stays in `.harness/`; cross-project preferences are opt-in; `harnesskit memory review`
shows all of it.

Gate: repeated violations of stated preferences under 10% on a simulated-user stream (about $20).

### Phase 6: proven in the field

Published packages; six agents run live; Terminal-Bench 2.1 and SWE-bench Verified against each
agent's own harness with the same models, 3 runs; a month of one real project's log.

Gate: more tasks solved than each agent's own harness with the same model (about $150 or more).

## 4. Beyond code: what a spec author writes

| Use case | Actions (tools) | Proof (`"proof": true`) | Same result (`"fingerprint"`) | `"irreversible"` | Never (hooks) |
|---|---|---|---|---|---|
| Talking to customers | knowledge search, order lookup, refund, send | claims grounded in the knowledge base or order; refund within policy | same intent and resolution | yes: send | promise beyond policy; expose another customer's data |
| Editing videos | cut, trim, captions, crop, render | duration, loudness, captions against the transcript, export spec | same edit list | no (renders are reversible) | overwrite source footage |
| Playing games | moves, observe, save, load | score, level cleared | same move or plan | no, with save states | forbidden moves |
| Data analysis | SQL, notebooks | totals reconcile, schema holds | same numbers | no | write to production tables |

The conductor, consult, lessons, the improvement loop and demand learning need nothing more.

## 5. How every phase is measured

Streams of tasks in order (a learning curve against the frozen harness), held-out streams, a plain
agent with the same budget, one switch per part, three runs per arm with variance, and the
person's measures (corrections per task, repeated violations, accepted on first try, cost per
accepted task, wall time).

## 6. Risks

Wrong labels (labels only from evidence or the person, with a no-label band), fitting recent tasks
(three runs of evidence, held-out trials), context bloat (token cost in every decision), injected
text becoming rules (the memory gate; untrusted text never becomes a skill, check or hook), gaming
the judge (protected checks, no network to graders), runaway cost (weekly budgets, trial caps), and
surprise behaviour (every change a git diff with its evidence, a review queue, one-command
rollback).
