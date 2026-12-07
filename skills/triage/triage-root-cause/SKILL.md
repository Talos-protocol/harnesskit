---
name: triage-root-cause
description: >-
  Explain why a triaged bug happens as up to three ranked, falsifiable
  hypotheses with code locations. Use in the triage root_cause phase, after a
  reproduction or observation, when asked why something fails, or when a fix
  needs a location before handing to a coding agent. Rules out state,
  environment, configuration and data before code, tests the top prediction
  without editing, and submits calibrated confidences.
metadata:
  harnesskit:
    harness: triage
    phase: root_cause
    gates: [root_cause.grounded]
    guards: [read-only]
    tools: [hk_status, hk_call_tool, hk_submit, code_view, code_search, code_list, shell_run]
    version: 0.1.0
---

# Root cause: ranked, falsifiable, located

A hypothesis is a **prediction** you could lose: "If X is the cause, then Y".
Up to three, ranked. The top one's confidence decides routing: classify can mark
the issue `ready-for-agent` only when the bug reproduced **and** the top
confidence is at least 0.7. This phase is read-only: run things, edit nothing.

## Steps

### 1. Confirm the phase

Call `hk_status(run_id)`. Read `case.repro` (status, capsule command),
`case.observe` (onset, candidate changes) and the recent changes in the brief.
Done when: `label` is `root_cause` and you know whether a red capsule exists.

### 2. Rule out the cheap layers first

Code does not change between runs; state does. Check, in order: **state**
(caches, locks, sessions), **environment** (versions, TZ, locale, env vars),
**configuration** (files, flags), **persistent data** (schema, bad rows), then
**code**. One check per layer, read-only; checks per layer in
`references/layers.md`.
Done when: each layer has a one-line verdict with the observation behind it, or
`n/a` with why.

### 3. Trace the failing path

From the frame that raises the symptom, walk back to the entry point with
`code_view` and `code_search` (via `hk_call_tool`, or your own read tools).
Done when: you can write the chain `entry -> ... -> raising frame` with
`file:line` for each hop.

### 4. Write ranked hypotheses

Write up to three. Each has: `summary`, `locations` (`path:line` or
`path#symbol`, paths that exist), `mechanism` (how the input becomes the
symptom), `prediction` ("If ..., then changing ... makes the capsule go
green / worse"), `confidence` 0-1, `evidence`.
Done when: each prediction would come out differently under at least one other
hypothesis.

### 5. Test the top prediction

Test it without editing tracked files: re-run the capsule with a changed input
or environment (`TZ=UTC sh .harness/capsules/42/repro.sh`), read logs, or
`git log -S'<symbol>'` for when the code arrived. Put the command and its result
in `evidence`.
Done when: the top hypothesis's evidence holds an observed result that supports
or refutes it, and the ranking reflects it.

### 6. Submit the hypotheses

Call `hk_submit(run_id, {"hypotheses": [...]}, request_id)`. Calibrate: 0.7 or
more only for a tested prediction that held; 0.3-0.6 for an untested but traced
mechanism; below 0.3 for a guess. Only the first three are kept.
Done when: status is `accepted` and every location in `case.root_cause` exists in
the repository.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| No capsule (`repro.status` is `no`) | Not reproduced | Lean on `case.observe` and the recent changes; cap confidence at 0.6 and say what reproduction would confirm |
| The trace stops at a dynamic call or a callback | Indirection | `code_search` for the registration site of the handler; follow the data, not the call |
| Two hypotheses predict the same outcome | Not distinguishing | Find the input or setting where they differ and make that the prediction |
| Testing the prediction needs an edit | Read-only phase | Copy the module into the capsule directory and run the copy, or leave it untested with confidence below 0.7 |
| A write was denied | Read-only guard or backstop | Revert any change (`git checkout -- <file>`); record the planned probe as the prediction instead |
