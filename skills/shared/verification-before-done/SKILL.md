---
name: verification-before-done
description: >-
  Prove a HarnessKit run's result before calling it done, fixed, passing or
  complete. Use before any completion claim, before ending a turn with a run
  open, when the last agent phase was accepted, or when a user asks whether the
  work is finished. Re-runs the real checks, removes debug probes, confirms the
  integrity checks and the run state, and reports evidence instead of a
  self-report.
metadata:
  harnesskit:
    harness: shared
    gates: [integrity.protected_files, finalize.tests, finalize.probes]
    guards: [no-bypass]
    tools: [hk_status, hk_verify, hk_finish, shell_run]
    version: 0.1.0
---

# Verification before done

**Evidence**, not self-report: a claim of done is a quoted exit code, a gate
verdict and a run state, all observed after your last edit. The run, not you,
decides done: it reaches `succeeded` when its last gate passes.

## Steps

### 1. Re-run the real checks

Run the run's own commands, not a subset you chose: the test command in
`case.commands.test` (coding) or the spec command in `case.spec.command`, then
the lint command if there is one. Run them after your last edit.
Done when: you have each command's exit code from a run newer than your last
edit, and the ones that passed at baseline pass now.

### 2. Remove debug probes

Tagged probes (`[DEBUG-xxxx]`) fail the coding finalize step. Find and delete
them, plus throwaway scripts outside the run's capsule or test paths:

```sh
git diff | grep -n '\[DEBUG-' ; git status --porcelain
```

Done when: the grep prints nothing and every untracked file is one the task
asked for.

### 3. Check the scope

Compare `git diff --stat` with what the run accepted: the localization's paths
(coding), the task's `area` (multi worker), the capsule directory (triage).
Done when: every changed file is inside that scope, or its change is named in
your report with the reason.

### 4. Run the integrity checks

Call `hk_verify(run_id)`. It re-checks, on the work tree, what your own edit and
shell tools could have broken: protected tests unchanged since the spec snapshot,
host and HarnessKit config untouched.
Done when: `hk_verify` returns `ok: true`.

### 5. Read the run state

Call `hk_status(run_id)`. `succeeded` means every gate passed and the code
phases (finalize, commit) ran. `active` means a phase still waits for your
submission: finish it with its phase skill. `hk_finish` on an active run ends
it as **abandoned**; call it only when the user asks to abandon.
Done when: `state` is `succeeded`, or you have reported `failed`/`abandoned`
with its `reason`.

### 6. Report with evidence

Report: the run state, the gates from `hk_status.gates` with pass/fail, the
commands and exit codes from step 1, the commit ids from `case.result.commits`
if any, and anything left open. Say `done` only when `state` is `succeeded`
and step 4 passed. For triage, research and multi, read `references/proof-bars.md`
for what counts as evidence.
Done when: every claim in the report points at an exit code, a gate verdict, a
commit id or a case field.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| A check that passed at baseline now fails | Your change broke it | Return to the phase skill (`coding-implement`) with the failing output as input; no completion claim |
| `hk_verify`: `protected_files` changed | A protected test was edited | Restore it from `refs/harnesskit/<run_id>/spec` and change the implementation instead |
| Probe grep prints lines | Debug logging left in | Delete the tagged lines, re-run step 1 so the evidence postdates the edit |
| A changed file is out of scope | Drive-by edit | Revert that hunk with `git checkout -p -- <file>`, or record why the task needs it |
| `state: active` after your last submit | A later phase is waiting (a review lens, implement after a hook rejection) | Load that phase's skill from `status-recovery`'s phase map and submit it |
| `state: failed` | Attempts exhausted or a terminal gate | Report `reason` verbatim with the last gate feedback; propose the next run, without a done claim |
