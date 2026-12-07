---
name: description-length
description: >-
  Run the long demo check. Use when a fixture needs a long description. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. Padding words keep growing here. 
metadata:
  harnesskit:
    harness: demo
    phase: run
    gates: [demo.passed]
    guards: [no-source-edits]
    tools: [shell_run, code_view]
    version: 0.1.0
---
# Demo

Run the demo check and submit its result to the harness.

## Steps

1. Run the check with `scripts/check.sh` and read its exit code.
   Done when: `scripts/check.sh` exits 0 and prints `OK`.
2. Submit the result with `hk_submit(run_id, payload, request_id)`.
   Done when: `hk_submit` returns `accepted: true`.

## Recovery

| Symptom | Recovery |
|---|---|
| `scripts/check.sh` exits 1 | Read the first failing input in `references/details.md` and correct it. |
| `hk_submit` returns a gate failure | Fix the field the gate message names, then resubmit. |
