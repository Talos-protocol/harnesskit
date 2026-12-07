---
name: coding-specify
description: >-
  Turn a coding task into an executable spec before any fix: a test that fails
  on today's code for a bug or feature, or passes and pins behaviour for a
  refactor. Use in the coding specify phase, when writing a failing test
  first, reproducing a bug as a test, or writing acceptance or
  characterization tests. Writes test files only, proves the spec gate locally
  (same result twice, failing on its assertion), and submits one command that
  runs only the spec.
metadata:
  harnesskit:
    harness: coding
    phase: specify
    gates: [spec]
    guards: [only-test-files, no-bypass]
    tools: [hk_status, hk_submit, hk_call_tool, code_view, code_search, code_create, code_edit, shell_run]
    version: 0.1.0
---

# Specify: red before green

The `spec` gate runs your command twice on today's code. It passes when both runs
agree and the command **fails** (bugfix, feature) or **passes** (refactor). Two
attempts. Once accepted, the spec files and every test that existed before the
run are **frozen**: the implement phase cannot change them, and a backstop
restores them if anything does. Get them right here.

## Steps

### 1. Confirm the phase

Call `hk_status(run_id)`. Read the task, `case.intake` (type, requirements), the
test command and the baseline from the brief.
Done when: `label` is `specify` and you know whether the spec must fail or pass.

### 2. Find the seam

The seam is the public interface where the behaviour is observable: an exported
function, a CLI command, an HTTP route. Find the existing test file nearest to it
and copy its framework, imports and style.
Done when: you have named the seam and the test file you are mirroring.

### 3. Write the tests

Bugfix: the smallest test that reproduces the bug. Feature: one acceptance test
per requirement. Refactor: characterization tests of current behaviour.
Expected values come from the task or an independent source, never from running
the code under test. Write only test paths; rules and examples:
`references/spec-rules.md`.
Done when: each requirement (or the bug) has an assertion whose expected value
you can trace to the task.

### 4. Write the spec command

One shell command, from the repo root, that runs only these tests:
`node --test test/slugify.test.ts`, `python -m pytest -q tests/test_slug.py`,
`go test ./slug -run TestUnicode`.
Done when: the command's output shows only your new tests ran.

### 5. Prove the gate locally

```sh
sh scripts/spec-check.sh fail '<command>'   # pass for a refactor
```

The gate only sees exit codes, so read the tail: the failure must be your
**assertion** (expected vs actual), not an import error, a typo or a missing
fixture. A test red for the wrong reason passes the gate and poisons implement.
Done when: the script prints `SPEC RED` (or `SPEC GREEN` for a refactor) and the
tail shows the assertion message.

### 6. Submit the spec

Call `hk_submit(run_id, {"test_files": [...], "command": "...", "rationale": "..."}, request_id)`.
`rationale`: which requirement each test pins, in a line each; it becomes the
body of the `test:` commit for a bug.
Done when: status is `accepted`, `gates` shows `spec` passed and `case.spec`
holds your command.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Guard: `you may only create or edit test files` | A write to source | Test through the public seam as it is; if nothing public reaches the behaviour, test one level up |
| Feedback: `must FAIL ... Exit codes: 0, 0` | The test passes today | The assertion misses the bug: use the exact failing input from the task |
| Feedback: `same result every run` | Flaky test | Pin time, seed, ordering and temp paths; avoid shared state between tests |
| Tail shows `Cannot find module` / `ImportError` / `SyntaxError` | Red for the wrong reason | Fix the import or syntax until the failure is the assertion, then re-check |
| Feedback: `must PASS` (refactor) | Characterization encodes a wish | Assert today's actual behaviour, even if odd; the refactor must preserve it |
| Status `failed` after two attempts | Spec gate exhausted | The run ends; report the last feedback and whether the behaviour has any public seam |
