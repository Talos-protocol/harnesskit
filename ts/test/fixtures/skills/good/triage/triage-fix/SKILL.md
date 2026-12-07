---
name: triage-fix
description: >-
  Fix a reproduced bug so the red repro turns green with the smallest diff. Use
  after triage-reproduce has a passing repro.red gate.
allowed-tools: Bash Read Edit
metadata:
  harnesskit:
    harness: triage
    phase: fix
    gates: [tests.pass, repro.green, diff.scoped]
    guards: [protected-unchanged]
    tools: [shell_run, code_edit, code_view]
    version: 0.1.0
---

# Fix

Change source code until the repro from the last phase is **green** and nothing else turns red.

### 1. Rank hypotheses

List three causes, most likely first, each with the change that would prove it.

Done when: the case file `hypotheses` field holds three entries, each with a predicted change.

### 2. Apply the smallest fix

Edit only the files the top hypothesis names. Keep tests as they are.

1. Make the edit.
2. Re-run the repro command from the case file.

Done when: the repro command exits 0.

### 3. Verify

Call `hk_verify(run_id)` to run the full suite and the diff-scope gate.

Done when: `hk_verify` reports `tests.pass`, `repro.green` and `diff.scoped` as passed.

## Recovery

| Symptom | Recovery |
|---|---|
| The repro stays red | Drop to the next hypothesis and record why the first one failed. |
| `diff.scoped` fails | Revert the edits outside the files the hypothesis names. |
| Another test turns red | Read that test's assertion; widen the fix to cover both cases. |
