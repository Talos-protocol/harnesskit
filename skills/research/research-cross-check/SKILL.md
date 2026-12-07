---
name: research-cross-check
description: >-
  Cross-check a research wave's verified claims for coverage, weak support and
  contradictions, then decide whether another wave is worth it. Use in the
  deep-research gap analysis (gaps.w<n>), when sources disagree, when a
  sub-question went unanswered, or when deciding whether research is
  saturated. Records contradictions by claim id without resolving them
  silently, and proposes next-wave sub-questions only for real gaps.
metadata:
  harnesskit:
    harness: research
    phase: gaps
    gates: [gaps.claims-exist]
    guards: []
    tools: [hk_status, hk_submit]
    version: 0.1.0
---

# Cross-check: gaps, weak spots, disagreements

You see the claim graph, not raw pages: each claim has an id, its sub-question,
its confidence and its source types. Your output steers the next wave or ends the
research. A contradiction you record reaches the writer; one you skip is lost.

## Steps

### 1. Read the claim digest

Call `hk_status(run_id)`. `label` is `gaps.w<n>`. The brief lists the question,
the plan and every verified claim as
`[c3] (q2, confidence 0.8, primary:vendor) text`.
Done when: you have the claims grouped by sub-question.

### 2. Mark coverage

For each sub-question: answered (claims that answer it), partly answered, or
unanswered.
Done when: every sub-question in the plan has one of the three marks with its
claim ids.

### 3. Mark weak support

A claim is weak when it rests on one source, only on secondary or tertiary
sources, or on confidence below 0.5.
Done when: every claim an answer depends on is marked strong or weak.

### 4. Find contradictions

Pairs of claims that cannot both be true as stated. Check first whether they
measure different things (p50 vs p95, list price vs paid, region, date); say so in
the note (`references/contradictions.md`). Record each as
`{"a": "c2", "b": "c5", "note": "..."}`; resolve none.
Done when: every pair of claims on the same quantity or fact has been compared.

### 5. Decide: saturate or plan the next wave

`saturated: true` when every sub-question is answered by strong claims and no
contradiction could be settled by more search. Otherwise propose next-wave
sub-questions only for unanswered parts, weak claims and settleable
contradictions, each with `boundaries` and an `angle` not used before for it.
Done when: each proposed sub-question names the gap (sub-question id, claim id or
contradiction) it closes.

### 6. Submit the gap analysis

Call `hk_submit(run_id, {"saturated", "next": [...], "contradictions": [...]}, request_id)`.
Done when: status is `accepted` and every claim id in `contradictions` exists in
the digest.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| A sub-question has zero claims | All findings were rejected or none were found | Propose it again with a new angle and a primary-source hint in `boundaries` |
| Contradiction cites an id not in the digest | Typo or a rejected finding | Use ids exactly as listed (`c` plus number) |
| Every claim is weak | Secondary-only sources | Propose one sub-question per key claim aimed at its primary source |
| Last wave of the tier | No wave follows whatever you propose | Set `saturated: true`; put remaining gaps in contradictions' notes so the writer lists them as open questions |
| `hk_submit` status `rejected` | Missing field | Send all three fields, `next` and `contradictions` as arrays (empty allowed) |
