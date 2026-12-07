---
name: triage-reproduce
description: >-
  Reproduce a reported bug as a red test before any fix. Use when triaging an
  issue, a failing report, or a regression that has no failing test yet.
license: MIT
metadata:
  harnesskit:
    harness: triage
    phase: reproduce
    gates: [repro.red, repro.symptom-match]
    guards: [no-source-edits]
    tools: [shell.run, repro.run, code.view]
    version: 0.1.0
---

# Reproduce

Turn the report into one **red** command: a test that fails on this bug and passes once it is fixed.

## Steps

1. Restate the symptom in one sentence: the input, the expected result and the actual result.
   Done when: the case file `symptom` field holds all three parts.
2. Write the smallest test that drives the reported code path. Pick a seam from `references/repro-patterns.md`.
   Done when: the test file exists under the repository's test directory.
3. Run it with `scripts/run-repro.sh <test-file>` and compare the failure with the symptom.
   Done when: the script exits 1 and its output contains the actual result from step 1.
4. Submit the repro with `hk_submit(run_id, {"test": <path>, "command": <cmd>}, request_id)`.
   Done when: `hk_submit` returns `gates: ["repro.red", "repro.symptom-match"]` as passed.

## Recovery

| Symptom | Recovery |
|---|---|
| The test passes on the current code | The seam misses the bug; move one layer closer to the report's entry point. |
| The test fails with a different error | Assert on the reported symptom itself, not on a crash nearby. |
| The failure is intermittent | Raise the reproduction rate with the loop in `references/repro-patterns.md`. |
| `repro.symptom-match` fails | Copy the exact message from the report into the assertion. |
