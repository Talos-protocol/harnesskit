# 28. The conductor: a model ladder that learns from the project's record

Status: built (2026-12-10). Extends doc 27 §8 (the model ladder). Code:
`rust/crates/hk-harness/src/conductor.rs`, `ladder.rs`; tests: `conductor::tests`,
`tests/ladder.rs`.

## 1. Why

Round 3 (engine-3, 74 tasks) showed the fixed ladder works: Haiku first, Sonnet or Opus only when
the evidence says so, reached Opus's accuracy (61 against 60 of 74). It also showed where the
money went: reviews were 35% of the cost and Sonnet or Opus redoing work another 59%, at Opus's
price ($0.145 a task against $0.149). The check that decides when to move up was the bottleneck:

- on triage the reviewer rejected 14 of 33 right answers, and the next model named the same file
  in 16 of 20 rejections;
- on research it approved 8 of the 12 wrong answers it saw;
- a review cost four to six times the Haiku attempt it checked.

A perfect judge of when to move up, choosing among the same three models, reached the same 61 of
74 at $0.084. The fixed ladder could not get there because it treats every kind of task and every
check the same, and forgets everything between tasks.

The same rounds held a cheaper signal. Two Haiku runs that give the same answer were right 89% of
the time on triage and 67% on research; when they disagreed, 8 to 47%. On triage that is a better
check than the Sonnet review, at a quarter of its price.

## 2. What other systems do

| System | Idea taken |
|---|---|
| Cascade routing (Dekoninck et al., ICLR 2025, arXiv 2410.10347) | routing and cascading are one decision: expected quality minus cost, solved over the remaining models; its gains depend on how good the quality estimates are |
| Signed rescue routing (2026) | learn whether escalating *changes the outcome*, not absolute correctness |
| Agreement-based cascades, semantic agreement (2025) | agreement between samples is a deferral signal that needs no model internals |
| Agent-as-a-Router / ACRouter (2026) | a router that reads a memory of past tasks and verified outcomes (k-nearest neighbours) and adds each new outcome to it |
| CodeRescue, SWE-Router (2026) | after a cheap model fails, choose between retrying, replanning and escalating; predict from the trajectory whether the cheap model will finish |
| Scrouting, CodeRouteBench (2026) | the headroom is cost, not accuracy: predict when the cheap model suffices |
| Inter-Cascade (2025) | the strong model writes reusable strategies into a similarity store that the weak model reads, so it improves and the strong model is called less |
| ReasoningBank (ICLR 2026), ACE (ICLR 2026) | distill lessons from failures as well as successes; keep them as itemized entries with helped/hurt counts, never as one rewritten summary; over-general lessons can mislead |
| Reference-guided judging (2024) | a judge's own answer helps only when the judge can solve the task |
| Conformal risk control for cascades (2026) | bound the error of what each stage accepts |

## 3. The record

Every attempt the ladder makes is kept on the board (`experience`, next to the claims and routes):
the kind of task (the harness), the model, the engine's evidence (strong, weak, none), the check
and its verdict, the result in a comparable form (`a:<normalised answer>`, `f:<first file>`, or
`t:<hash of the change>`), the cost of the work and of the check, and the lessons it was given.

An attempt is labeled right or wrong by what happened after it, without a person:

| Event | Label |
|---|---|
| tests that failed before the change pass after it | right |
| no result, or the checks rejected it | wrong |
| sent up, and the next model gave the same result (for code: left the change as it was) | right |
| sent up, and the next model changed the result (for code: rewrote at least half of the changed lines) | wrong |
| code the next model edited less than that | no label: a small edit may be cosmetic or the one-line fix that made it work |
| `harnesskit models rate <ladder> right\|wrong` | what the person says |

A result a check passed is accepted, so nothing labels it. An **audit** sends a share of accepted
results to the next model anyway (`[models] audit`, 10% by default, the full rate until a check has
ten labeled passes on a model, a quarter after). Audited labels count `1/p`, so the estimates of how
often a check passes a wrong result stay unbiased (inverse-propensity weighting).

## 4. What it estimates

Per kind of task, with earlier tasks that resemble this one counting up to four times as much
(word overlap, as routing did):

- for each model: how often its unproven result is right, how often it proves its result with
  tests or ends with nothing, and what it costs;
- for each check on each model: how often it passes a right result and how often it catches a
  wrong one, and what it costs.

Each starts from a weak prior (four pseudo-observations): Haiku right 60% of the time, Sonnet 75%,
Opus 85%; a review passes 85% of right results and catches 60% of wrong ones, an agreement check
85% and 50%. The priors are generic, not fitted to any benchmark.

## 5. How it decides

The value of a result is `value × P(right) − cost`, with `[models] value` what a right result is
worth to the person (default $1). The conductor solves the ladder backwards: the value of running
tier `t` is its cost, plus its chance of no result times the value of going up, plus its chance of
proving the result, plus its chance of an unproven result times the best of:

- **accept**: `value × p`;
- **send it up** to the best tier above (it may skip one);
- **check** with `agree` (a second run of the same model, blind to the first: the files the first
  run created are set aside; it runs a step higher in effort and is told to work the answer out
  afresh, so it does not simply repeat the first run's mistake) or `review` (the lean Sonnet
  review): pass and accept, fail and send it up.

It uses this three ways: where to start (it can skip a model rarely right on this kind of task),
what to do with each unproven result, and where to send a result that failed.

Guards: a model with fewer than five known results on a kind of task always has its unproven
results checked, and one with fewer than three is never skipped. Until three ladders have run on a
kind of task the conductor decides on its estimates' means (it behaves like the fixed ladder:
check, then up); after that it samples them from their posteriors (Thompson sampling), so a check
it knows little about still gets tried.

Every decision is recorded with the expected value of each option and the record behind it
(`weighed` in the ladder's attempts).

## 6. Lean tiers

Round 4 measured Opus at $0.28 a coding task inside the ladder against $0.156 on its own: 7.2
turns against 3.4, each turn re-reading the context. Two of the extra turns were plumbing. Every
tier session now gets the harness's tools declared up front (`ENABLE_TOOL_SEARCH=false`, so no
turn is spent looking them up) and the task as a file for its MCP server (the run starts itself
on the first tool call). The cheapest tier is still told to call `hk_start`, whose brief helps it;
a stronger tier is told the run is already started and can work at once, as strong models do
best with little scaffolding.

### Beyond code

The conductor learns from evidence, labels and costs, so it works for any harness a spec
describes (`spec.rs`):

- a check marked `"proof": true` makes its pass strong evidence, as passing tests are for code;
- a `"fingerprint"` command says when two results are the same, for the agreement check and for
  labels;
- `"irreversible": true` (a reply sent, a payment made) puts every tier in draft: landing is
  held back (`HK_DEFER_LAND`), no second run or audit acts twice, and the accepted result lands
  once;
- `[models] minute` prices waiting, so a live conversation moves up or hands off sooner than a
  batch job.

### Consult before handing over

Every session served by the engine has a `consult` tool: the agent asks the strongest model on
the ladder (or `[models] consult`) a question in a short session with no tools, gets a few lines
of advice with the task and its changes in view, and keeps the task. At most `[models] consults`
(2) a task; the ladder counts their cost in the attempt.

### A second try before moving up

After a failure (no result, a rejection, a failed check, or a result judged likely wrong), the
conductor weighs one more option besides moving up: the same model tries once more with advice,
the reviewer's reasons when there are some, else a few lines from the strongest model. Its value
is the ladder solved again with that model's record of second tries (`Exp.retry`; prior: 60% of
its first-try rate). It is offered once per tier and only after three ladders of a kind, so a new
project behaves like the fixed ladder. A same-model retry is never taken as a second opinion: an
attempt is labeled by the next stronger model or by a later attempt tests proved.

### Shadow, replay, costs, sandbox

- `run --shadow` drafts beside a person and never lands; `harnesskit models truth <ladder>
  <file>` gives what the person did and labels every attempt against it.
- Each decision is logged with its inputs (`decisions` in `ladder.json`); `harnesskit runs replay
  <ladder>` re-derives them from the record as it stood, with the same seed.
- Tools report costs besides tokens as `{"usd": …}` lines in `$HK_COST_FILE`.
- Tiers act only through the harness's tools by default (`[models] tier_tools = "harness"`):
  Claude Code's Bash, Edit, Write and web tools are off for them, so every command runs in the
  harness's sandbox (no network) and every edit through its checks.

## 7. Lessons

When a model fixes what a cheaper one got wrong (the earlier result was labeled wrong and the
later one is the outcome), the later model was asked to end with one `LESSON:` line: what the
earlier attempt got wrong and how to avoid it, in general terms. The engine keeps it in the shared
memory as a procedure tagged `lesson:ladder` and the kind of task, anchored to the files changed
(so it goes stale when they change). The next tasks of that kind get the three lessons that match
them best, fenced as notes from earlier runs. When the first attempt of a task that was given
lessons is labeled, each lesson is told whether it helped; the memory engine stops recalling items
that keep hurting.

## 8. What a person sees

```bash
harnesskit models                  # per kind of task: each model's record, each check's record, what it would do now
harnesskit models rate <ladder> right
```

```toml
[models]
ladder = ["haiku", "sonnet", "opus"]   # add "haiku@high" to let it try more effort before a bigger model
verifier = "sonnet"
learn = true            # false: the fixed ladder (every unproven result reviewed)
value = 1.0             # dollars a right result is worth: higher spends more to be sure
judges = ["agree", "review"]
audit = 0.1
lessons = true
```

## 9. Limits

- Labels from the next model assume the stronger model is right when it changes a result. Two
  models wrong the same way label a wrong result right.
- Code results are labeled only when the next model kept the change or rewrote most of it; the
  edits in between teach nothing, so code learns slowly without tests the harness can run.
- The value of a right result is one number per project; a team that cares more about some tasks
  needs per-kind values (not built).
- Similarity is word overlap; embeddings would find related tasks better.
- Wall time is not in the decision; a person waiting may prefer starting higher.
