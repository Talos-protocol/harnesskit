---
name: coding-review
description: >-
  Review a coding run's change through exactly one lens (skeptic, architect or
  minimalist) with a fresh context, and submit evidenced issues. Use in the
  coding review phases (review.skeptic, review.architect, review.minimalist),
  when asked for an independent review of a diff, or when acting as the
  reviewer sub-agent for a HarnessKit run. Judges the change against the
  author's stated intent and assumptions; every blocking issue cites a diff
  line or a test result and offers options.
metadata:
  harnesskit:
    harness: coding
    phase: review
    gates: [review.evidence]
    guards: [read-only]
    tools: [hk_status, hk_submit, code_view, code_search, shell_run]
    version: 0.1.0
---

# Review: one lens, evidence or nothing

You did not write this change. The brief gives the task, the author's intent and
assumptions, the spec and its result, the author's summary and the diff. Look
**only** through your lens. A blocking issue without concrete evidence is
discarded by the harness; a blocking issue with evidence sends the change back to
implement. Read and run; edit nothing. Best run as a sub-agent with only the brief.

## Steps

### 1. Take your lens

Call `hk_status(run_id)`. `label` is `review.skeptic`, `review.architect` or
`review.minimalist`. Lens questions: `references/lenses.md`.
Done when: you have the lens's question written at the top of your notes.

### 2. Restate intent and assumptions

Quote the author's intent and each assumption from the brief.
Done when: each assumption is marked `holds`, `wrong (evidence)` or `untested`.

### 3. Read every hunk through the lens

Skeptic: find an input, state or sequence that breaks the change; run it
(`node -e`, a one-off test outside the tree) when you can. Architect: is this the
right place and shape for the intent? Minimalist: what can be deleted without
losing the intent? `code_view` the surrounding code for each hunk.
Done when: every hunk in the diff has a lens verdict, even if `fine`.

### 4. Write each issue with evidence

Per issue: `severity` (`blocking` only when it defeats the intent or breaks
behaviour), `location` (`file:line` in the diff), `evidence` (the diff line, the
failing input and its output, or the test result), `options`: two or three,
recommended first, including "do nothing" where reasonable.
Done when: every issue has a location inside the diff and non-empty evidence.

### 5. Submit the verdict

`approve` when no issue is blocking, otherwise `request_changes`. Call
`hk_submit(run_id, {"verdict": "...", "issues": [...]}, request_id)`.
Done when: status is `accepted` and the verdict matches the issues (any
blocking issue means `request_changes`).

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| An issue rests on taste (naming, ordering) | Style, not substance | Mark it `non_blocking` or drop it; blocking is for correctness, fit or necessity |
| You cannot produce a counterexample | Suspicion only | Record it `non_blocking` with the input you would try; blocking needs an observed result |
| The diff is beyond your lens | Another lens covers it | Note it in one `non_blocking` issue for the round's other lenses; stay in yours |
| `hk_submit` status `rejected` | Issue missing a field or bad enum | Each issue needs `severity`, `location`, `evidence`, `options` (array) |
| Your run attempt edited a file | Read-only phase | `git checkout -- <file>`; put the experiment in a temp directory outside the repo |
