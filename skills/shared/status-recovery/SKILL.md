---
name: status-recovery
description: >-
  Resume a HarnessKit run after the host compacted or lost its context. Use
  when a summary says a run was in progress, when you hold a run_id but not
  its phase, after a crash or restart mid-run, or when unsure whether a
  submission went through. Rebuilds state from hk_status and the case file,
  never from memory, then reloads the right phase skill.
metadata:
  harnesskit:
    harness: shared
    gates: []
    guards: []
    tools: [hk_status, hk_verify, hk_submit, shell_run]
    version: 0.1.0
---

# Status recovery

The **journal** is the source of truth; your memory of the run is a summary of a
summary. Every fact you act on after compaction comes from `hk_status`.
The server rebuilds the session from `journal.jsonl`, so a resumed run is exactly
where the journal says, including the case file and every gate verdict.

## Steps

### 1. Find the run id

Use the `run_id` from your compacted summary. Without one, run:

```sh
sh skills/shared/status-recovery/scripts/find-run.sh "$PWD"
```

It prints `active <run_id>` (from `.harness/active.json`) and recent runs.
Prefer `active`; otherwise pick the recent run whose harness matches the task.
Done when: you hold exactly one `run_id`.

### 2. Read the status

Call `hk_status(run_id)`. Read `state`, `phase`, `label`, `attempt`, `gates`
and `case`, plus the phase brief and any gate `feedback`.
Done when: you can state the run's state, its current label and attempt, and the
last entry of `gates` with its pass/fail.

### 3. Stop if the run has ended

`state` other than `active` means there is no phase to work in:
`succeeded`, `failed` or `abandoned` are final; `suspended` waits on an external
outcome (an approval or an unknown side effect).
Done when: for an ended run you have reported `state` and `reason` to the user
and sent no `hk_submit`; for `active`, go on.

### 4. Treat accepted phases as facts

Every phase before the current label has passed its gates; its output is in
`case` (`case.intake`, `case.repro`, `case.plan`, `case.tasks`, ...). Build on
it. The phase list per harness is in `references/phase-map.md`. If
`.harness/runs/<run_id>/handoff.md` exists, read its Doing, Ruled out and Next
action: that is judgement the journal does not hold.
Done when: you have listed each accepted phase with the case field holding its
output, and you plan no work that redoes one.

### 5. Reconcile the work tree

Your edits from before compaction are in the tree, not in the journal. Run
`git status --porcelain` and `git diff --stat`, then call `hk_verify(run_id)`
to run the integrity checks (protected files unchanged, among others).
Done when: `hk_verify` returns `ok: true`, or every failing check is listed with
the file it names.

### 6. Reload the phase skill

Load the skill for this harness and phase from `references/phase-map.md`
(`coding` + `implement` is `coding-implement`). If `attempt` is above 1, the
last gate feedback is your first input: start at the step it points to.
Done when: the phase skill is loaded and you have named the step you resume at.

### 7. Resume the interrupted request

If your summary names a request you sent without seeing its response, resend it
with the **same** `request_id` and the same payload: the server returns the
recorded response and appends nothing. Every new request gets a new id.
Done when: the response to the interrupted request (or to your next new one) is
read and its `status` acted on.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `find-run.sh` exits 1 | No run in this worktree | Check you are in the worktree the run was opened in (`git rev-parse --show-toplevel`); open a new run only if none exists anywhere |
| Two `recent` runs match the task | Re-run of the same input, or two tasks | Call `hk_status` on each and keep the one with `state: active` |
| `hk_status`: unknown or expired run | Wrong id or handle expired | Use `find-run.sh`; if expired, `hk_open` a new run and say so to the user |
| `RequestConflict` on resend | Same `request_id`, different payload | You changed the payload: send it under a new `request_id` |
| `hk_verify`: protected file changed | A pre-compaction edit hit a protected file | Restore it from the snapshot: `git checkout refs/harnesskit/<run_id>/spec -- <file>`, then call `hk_verify` to confirm |
| `state: suspended` | An external effect's outcome is unknown | Report it to the user with `reason`; the run waits on a human resolution |
