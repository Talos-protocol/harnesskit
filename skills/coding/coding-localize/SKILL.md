---
name: coding-localize
description: >-
  Find exactly where a coding change must be made, read-only, and submit ranked
  hypotheses with verified locations. Use in the coding localize phase, when
  asked where a bug lives or where a feature belongs, or before implementing in
  unfamiliar code. Works coarse to fine (files, symbols, lines), weighs state
  and configuration before code for bugs, finds the analogous code for
  features, and lists the tests that guard the area.
metadata:
  harnesskit:
    harness: coding
    phase: localize
    gates: [localize.paths-exist, readonly.diff-empty]
    guards: [read-only]
    tools: [hk_status, hk_submit, hk_call_tool, code_list, code_search, code_view, shell_run]
    version: 0.1.0
---

# Localize: where, with proof

The implementer, the reviewers and the scope check all start from your
locations. Every path you cite must exist; the tree must be exactly as you found
it when you submit. Read, search, run read-only commands; edit nothing.

## Steps

### 1. Confirm the phase

Call `hk_status(run_id)`. Read the intake, the repository map and, for a bug, the
spec command and its failure output (`case.spec`). Save the tree state:
`git status --porcelain > "${TMPDIR:-/tmp}/hk-before-<run_id>"`.
Done when: `label` is `localize` and the tree state is saved.

### 2. Narrow to files

Search for the task's identifiers, error strings, flags and routes (`code_search`,
`git grep -n`). For a bug, start from the spec's failure output and stack.
Unfamiliar layout: load `coding-explore-codebase`.
Done when: you have at most five candidate files, each with the search hit that
put it there.

### 3. Narrow to symbols and lines

`code_view` each candidate around the hits; follow one hop of callers and
callees. For a feature, find the **analogue**: existing code doing the nearest
thing, whose pattern the change should copy.
Done when: each candidate is reduced to `path`, `symbol` and a line range you
have read.

### 4. Rank the hypotheses

Bug: two or three hypotheses, each with a check that tells it apart ("if the
accent table is missing Ü, then `slugify('Ü')` returns `-`"); weigh state,
environment and configuration before code. Feature: where the change goes and
which analogue it follows. Confidence 0-1 per hypothesis. Worked payloads:
`references/hypotheses.md`.
Done when: hypotheses are ranked and their confidences sum to about 1 or less.

### 5. List the related tests

Tests that import or exercise the located code (`git grep -ln '<module>' -- '*test*'`).
These are the regression tests implement must keep green.
Done when: every listed test file exists and touches a located symbol.

### 6. Verify and submit

Check every path, then the tree:

```sh
sh scripts/paths-exist.sh src/slugify.ts:12 test/slugify.test.ts
git status --porcelain | diff "${TMPDIR:-/tmp}/hk-before-<run_id>" -
```

Call `hk_submit(run_id, {"hypotheses": [{"summary", "locations": [{"path", "symbol", "lines"}], "confidence"}], "related_tests": [...]}, request_id)`.
Done when: the script exits 0, the diff prints nothing, and status is `accepted`.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `paths-exist.sh`: `MISSING` | Guessed or misspelt path | `code_list` the directory and cite the real file, or drop the location |
| `git status` differs from step 1 | An edit during a read-only phase | `git checkout -- <file>` (or delete the new file), then re-run the check before submitting |
| More than five candidate files | Searching words, not identifiers | Search the exact error string or the symbol from the stack; follow imports from the entry point |
| No analogue for a feature | Genuinely new pattern | Say so in the summary and pick the module whose responsibility it is |
| `hk_submit` status `rejected` | Location without `path`, or missing `confidence` | Every location needs `path`; every hypothesis needs `summary`, `locations`, `confidence` |
