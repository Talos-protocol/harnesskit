---
name: coding-implement
description: >-
  Make the smallest change that turns the executable spec green without
  touching protected tests. Use in the coding implement phase, after a spec
  and localization were accepted, when the implementation gate returned
  feedback, when review sent back blocking issues, or when a git hook rejected
  the commit. Edits at the localized site, runs the spec, suite and lint the
  gate will run, removes debug probes, and submits a short summary.
metadata:
  harnesskit:
    harness: coding
    phase: implement
    gates: [implementation, integrity.protected_files, git_hooks]
    guards: [protected-tests, no-bypass]
    tools: [hk_status, hk_submit, hk_verify, hk_call_tool, code_view, code_search, code_edit, code_create, shell_run]
    version: 0.1.0
---

# Implement: green, with the tests untouched

The `implementation` gate first compares every **protected** test (each test that
existed before the run, plus the spec) with the post-spec snapshot and restores
any that changed. Then it runs the spec command, the full suite and lint. It
passes when nothing was restored, the spec exits 0, lint exits 0, and the full
suite exits 0 (if it passed at baseline). Default: three attempts. Change the
implementation; the tests are the contract.

## Steps

### 1. Read why you are here

Call `hk_status(run_id)`. The brief says which entry this is: the first, after
review (a list of blocking issues), or after a git hook rejected the commit (its
output). On attempt 2 or later, the gate feedback is your first input. What each
entry expects back: `references/entries.md`.
Done when: you can name the entry reason, the attempt, and the failing check or
issue you will address first.

### 2. Change the localized site

Start at the top hypothesis in `case.localization`. Make the smallest change that
satisfies the spec and the requirements; copy the analogue's pattern for a
feature. Tag any temporary log `[DEBUG-<4 hex>]` so step 5 finds it.
Done when: your diff touches only non-test files, or new test files of your own.

### 3. Run the spec

Run the spec command from `case.spec.command`.
Done when: it exits 0.

### 4. Run what the gate runs

Run `case.commands.test` and `case.commands.lint`.
Done when: lint exits 0, and the full suite exits 0, or, when the baseline
already failed, fails only on the tests that failed at baseline.

### 5. Clean up and check scope

```sh
git diff | grep -n '\[DEBUG-' ; git diff --stat
```

Delete every probe. Compare the changed files with the localization.
Done when: the grep prints nothing and each changed file is in the localization
or named in your summary with the reason.

### 6. Submit the implementation

Call `hk_submit(run_id, {"summary": "..."}, request_id)`: what changed and why in
at most four lines; reviewers read it beside the diff. After review entries,
answer each blocking issue: fixed (where), or wrong (with evidence).
Done when: status is `accepted` and `gates` shows `implementation` passed. The
run continues to review lenses, finalize and commit; if a hook rejects the
commit, you return here with its output.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Guard: `is a protected test file` | An edit to a frozen test | Change the code under test; if the test truly contradicts the task, say so in the summary and let review decide |
| Feedback: `Protected test files were changed ... restored` | Something rewrote a test (formatter, snapshot update) | Rerun without the writer (`--ci`, no `-u`), then fix the implementation |
| Feedback: `spec exit 1` | Spec still red | Read the spec's assertion output; return to the localization's next hypothesis if the top one is wrong |
| Feedback: `full suite exit 1` with spec 0 | Regression elsewhere | Run the failing test alone, read the related tests from localization, narrow the change |
| Guard: `bypass hooks or checks` | `--no-verify`, `core.hooksPath`, `SKIP_*=` | Fix what the hook reports; run the hook's own command (`pnpm lint`) to reproduce it |
| Status `failed`: `still failing after 3 attempts` | Attempts exhausted | Report the last feedback; use `handoff` to record the hypotheses tried and their results |
