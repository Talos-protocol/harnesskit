---
name: multi-integrate-merge
description: >-
  Get a finished task onto the integration branch of a multi-agent run, or
  decide retry or drop when it cannot get there. Use after a worker's attempt
  passes its own checks, when the merge gate fails, when a task passes in its
  worktree but fails on the integration branch, in a supervise entry
  (supervise.<task>.<n>), or before the final acceptance. Predicts the merge,
  reproduces failures on a scratch copy of the integration branch, attributes
  them, and submits a supervision decision.
metadata:
  harnesskit:
    harness: multi
    phase: merge
    gates: [merge, acceptance.global]
    guards: [integration-readonly]
    tools: [hk_status, hk_submit, shell_run]
    version: 0.1.0
---

# Integrate and merge: only the gate says merged

Code merges each task's branch into `hk/<run_id>/integration` with `--no-ff`,
then runs that task's acceptance command and the global acceptance there. A
conflict aborts the merge (exit 9); a failing check reverts it. The verdict is
recorded as gate `merge`. You supervise: you cannot mark a task done, only retry it
with a sharper objective or drop it. The integration worktree is the gate's;
commit nothing there by hand.

## Steps

### 1. Read the verdict

Call `hk_status(run_id)`. Find the task's `merge` entry in `gates`, its attempt
in `case.runs`, and `case.merged`. In a supervise entry (`label`
`supervise.<task>.<n>`) the brief states the failure, derived by code.
Done when: you know pass or fail, the exit code, and the attempt number.

### 2. Predict the merge

```sh
sh scripts/merge-preflight.sh hk/<run_id>/integration hk/<run_id>/<task>-a<n>
```

Done when: it prints `CLEAN`, or `CONFLICT` lines; for conflicts switch to
`multi-resolve-conflicts`.

### 3. Reproduce the failure on a scratch copy

A clean merge that failed its checks: replay it outside the gate's worktree.
Commands in `references/scratch-merge.md`: a detached temporary worktree at the
integration head, merge the task branch, run the task's acceptance, then the
global acceptance, then remove the worktree.
Done when: you know which command fails on the merged tree and its first error
line.

### 4. Attribute the failure

Compare with the task's own worktree, where acceptance passed. The difference is
what merged since the task's base: `git log --oneline <base>..hk/<run_id>/integration`.
Name the merged task (its merge commit reads `merge: <task> <title>`), or the
environment if the failure is unrelated and flaky.
Done when: the failure is attributed to a task id or the environment, with the
log or output line that shows it.

### 5. Decide retry or drop

Retry when a new attempt can pass: the revised objective names what merged
(`api renamed getTodos to listTodos in src/api/todos.ts`), what to build on, and
the failing output. Drop when the task is superseded or impossible; its
dependents are dropped too. Call
`hk_submit(run_id, {"action": "retry" | "drop", "reason": "...", "revised_objective": "..."}, request_id)`.
Done when: status is `accepted` and `case.supervisor_log` ends with your decision.

### 6. Predict the final acceptance

When every task is merged or dropped, code runs the global acceptance on the
integration branch; the run succeeds only with it passing and nothing dropped.
Run it yourself first: `(cd .harness/worktrees/<run_id>/integration && <global_acceptance>)`.
Done when: it exits 0, or its failure is attributed as in step 4.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Brief: `merge conflict with the integration branch` | Textual conflict (exit 9) | Load `multi-resolve-conflicts` |
| Brief: `gates failed on the integration branch` | Semantic conflict or an integration-only failure | Steps 3-4, then retry with the attributed change named in the objective |
| Brief: `scope violations: ...` | The worker wrote outside its area | Retry with the offending files named under do-not-modify, or drop if the slice cannot be done inside its area |
| Brief: `agent failed: ...` | The worker's coding run exhausted its gates | Retry with the child's last gate feedback in the objective, or drop with that reason |
| Last attempt used | No retry left (default 2 attempts) | Submit `drop` with the attributed reason so the run's failure explains itself |
| Global acceptance fails after all merges | Cross-task interaction | Attribute with step 3 on the full integration head; report it, since no task is left to retry |
