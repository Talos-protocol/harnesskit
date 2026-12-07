---
name: research-synthesise-with-citations
description: >-
  Write the research report from verified claims only, with a claim marker on
  every factual sentence. Use in the deep-research write phase, when turning
  research findings into an answer or report, or when the citations gate
  rejected a draft for unknown markers or uncited paragraphs. Answers first,
  follows the sub-questions, surfaces every recorded contradiction, keeps
  numbers exactly as claimed, checks citations locally, and lists open
  questions.
metadata:
  harnesskit:
    harness: research
    phase: write
    gates: [citations, grounding.numbers]
    guards: []
    tools: [hk_status, hk_submit, shell_run]
    version: 0.1.0
---

# Synthesise with citations: the graph, nothing else

The report may state only what the verified claims state. The `citations` gate
fails a draft with a marker that names no claim, or a paragraph containing a digit
with no marker. Three attempts. After it passes, code appends a claims index (each
cited claim with its verbatim quotes) and a bibliography, so readers can check
every sentence.

## Steps

### 1. Read the claims

Call `hk_status(run_id)`. The brief lists every verified claim as `[cN] ...`,
the scope (tier, assumptions) and `Known contradictions`. Save the claims as JSON
for step 6: `case.claims` (id and text are enough).
Done when: you have the claims file and the list of contradictions.

### 2. Outline from the claims

Answer first, then one section per sub-question, then contradictions and limits.
Under each heading list the claim ids it will use. A worked example:
`references/outline.md`.
Done when: every claim you intend to cite sits under one heading, and every
contradiction has a place.

### 3. Write the answer

Every sentence that states a fact ends with its markers: `... in Q3 [c3].`,
`... [c1][c4].` Use numbers, units, names and qualifiers exactly as the claim
states them. Facts you know but no claim states stay out. State the scope's
assumptions where they shape the answer.
Done when: every paragraph with a number or a named fact carries at least one
marker, and each number appears in a claim that paragraph cites.

### 4. Surface the contradictions

For each recorded contradiction, one sentence or short paragraph citing both
claims and the reason they differ, if the note gives one ("c2 is the 4.x limit,
c5 the 5.x limit [c2][c5]").
Done when: every pair in `Known contradictions` is cited together once.

### 5. List the open questions

What the claims could not answer: unanswered sub-questions, weak-only answers,
unsettled contradictions. Questions, not speculation.
Done when: each open question names the sub-question or claim it comes from.

### 6. Check citations locally

Save the report and run:

```sh
node scripts/cite-check.mjs report.md claims.json
```

It mirrors the gate and adds `grounding.numbers`: each number must occur in a
claim the paragraph cites.
Done when: it prints `citations ok`.

### 7. Submit the report

Call `hk_submit(run_id, {"report": "<markdown>", "open_questions": [...]}, request_id)`.
Done when: status is `accepted`, `gates` shows `citations` passed, and
`case.report` holds the rendered report.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Feedback: `unknown claim marker [c9]` | Marker for a rejected or invented claim | Use only ids from the brief; remove the sentence if no claim supports it |
| Feedback: `uncited factual paragraph` | A digit (a year, a version) without a marker | Add the marker of the claim it comes from, or remove the number |
| `cite-check`: `number N is not in the claims this paragraph cites` | Rounded, converted or remembered number | Copy the claim's number; cite the claim that holds it |
| No claim answers the main question | Research came back thin | Say so in the first paragraph and move it to open questions; state what the claims do show |
| Status `failed` after three attempts | Citations still invalid | Report the gate's last problems verbatim; no report is rendered |
