---
name: research-decompose
description: >-
  Start a deep-research run: interpret the question, pick the effort tier, and
  split it into non-overlapping sub-questions with boundaries and distinct
  angles. Use when asked to research, compare, survey or investigate a
  question through HarnessKit, in the research scope and plan phases, or when
  a plan's sub-questions overlap. Records assumptions instead of asking, sizes
  the work by tier, and submits a plan the researchers can run in parallel.
metadata:
  harnesskit:
    harness: research
    phase: scope
    gates: [plan.distinct]
    guards: []
    tools: [hk_open, hk_status, hk_submit]
    version: 0.1.0
---

# Decompose: tier, then disjoint sub-questions

Two submissions: `scope` (tier, assumptions, boundaries), then `plan`
(sub-questions). The tier fixes how many researchers, waves and tool calls the run
gets; the plan decides what each researcher may touch. Overlap wastes budget and
produces duplicate claims, so each sub-question says what it leaves to whom.

## Steps

### 1. Open the run

Call `hk_open("research", {"question": "<verbatim>"})`, or `hk_status(run_id)` if
open. The brief carries today's date.
Done when: `label` is `scope` and you have today's date.

### 2. Interpret the question

Write the question's key terms with the meaning you will use, the time window,
the population or geography, and what a complete answer contains. Every gap you
fill is an **assumption**; record it and proceed.
Done when: no term in the question is left with two readings unresolved.

### 3. Pick the tier

`lookup` (a single fact), `comparison` (two to four things), `survey` (the state
of a field), `investigation` (contested or multi-part). Limits per tier and the
profile caps: `references/tiers.md`.
Done when: the tier's limits fit the answer you described in step 2.

### 4. Submit the scope

Call `hk_submit(run_id, {"tier", "assumptions", "boundaries"}, request_id)`.
`boundaries`: what the whole run will not cover.
Done when: status is `accepted`, `label` is `plan`, and `case.scope.tier` is set
(it may be capped below what you chose).

### 5. Split into sub-questions

At most as many as the tier's researchers. Give each an `id` (`q1`, `q2`, ...),
the `question`, `boundaries` naming what it leaves to which sibling ("not
pricing: q3"), and an `angle` no sibling shares: primary data, official
documentation, practitioner reports, critiques and failures, recent changes.
Done when: no two sub-questions could cite the same finding, and their union
answers the question.

### 6. Submit the plan

Call `hk_submit(run_id, {"sub_questions": [...]}, request_id)`. Only the first
N (the tier's researchers) are kept, so order by importance.
Done when: status is `accepted` and `case.plan` lists your sub-questions.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `case.scope.tier` lower than chosen | Profile cap (`fast` forces lookup; `standard` caps investigation at survey) | Re-split for the capped researcher count; merge the least important sub-questions |
| Two sub-questions share a likely source | Split by topic, not by angle | Re-split by angle or by entity; give each a boundary naming the other |
| More sub-questions than researchers | Plan too fine | Merge siblings with the same angle; the extras are dropped otherwise |
| `hk_submit` status `rejected` | Missing `boundaries` or `angle`, or bad tier | Every sub-question needs all four fields; tier from the four listed |
| The question embeds a false premise | Contested framing | Make one sub-question test the premise, and record the premise as an assumption |
