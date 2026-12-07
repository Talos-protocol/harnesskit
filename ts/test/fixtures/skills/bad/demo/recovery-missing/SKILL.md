---
name: recovery-missing
description: >-
  Run the recovery-missing demo check and submit its result. Use when a fixture needs the recovery-missing case.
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

Run the demo check (input format in `references/details.md`) and submit its result.

## Steps

1. Run the check with `scripts/check.sh` and read its exit code.
   Done when: `scripts/check.sh` exits 0 and prints `OK`.
2. Submit the result with `hk_submit(run_id, payload, request_id)`.
   Done when: `hk_submit` returns `accepted: true`.

