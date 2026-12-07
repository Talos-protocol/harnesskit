---
name: redact-secrets
description: >-
  Redact credentials from logs and captured output before showing them. Use when
  quoting command output, HTTP traces or environment dumps.
metadata:
  harnesskit:
    harness: shared
    version: 0.1.0
---

# Redact secrets

## Steps

1. Pipe the text through `scripts/redact.sh` before quoting it.
   Done when: the script exits 0 and its output replaces every token with `<REDACTED>`.
2. Quote only the lines that carry the signal.
   Done when: the quoted block is 20 lines or fewer.

## Recovery

| Symptom | Recovery |
|---|---|
| `scripts/redact.sh` exits 2 | The input is binary; describe it in words and quote nothing. |
