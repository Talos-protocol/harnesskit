---
name: host-gate-tool
description: >-
  Run the host-gate-tool demo check and submit its result. Use when a fixture needs the host-gate-tool case.
metadata:
  harnesskit:
    harness: demo
    phase: run
    gates: [demo.passed]
    guards: [no-source-edits]
    tools: [shell.run, code.view]
    version: 0.1.0
---
# Demo

Run the demo check and submit its result to the harness.

## Steps

1. Run the check with `scripts/check.sh` and read its exit code.
   Done when: `scripts/check.sh` exits 0 and prints `OK`.
2. Record the result in the case file.
   Done when: `case.json` contains a `result` field.

## Recovery

| Symptom | Recovery |
|---|---|
| `scripts/check.sh` exits 1 | Read the first failing input in `references/details.md` and correct it. |
| `case.json` is missing | Create it with `{}` and record the result. |
