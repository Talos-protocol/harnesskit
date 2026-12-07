---
name: multi-brief-worker
description: >-
  Brief, dispatch and check one worker for one task of a multi-agent run. Use
  when a multi run's task is ready to execute, when delegating a slice to a
  sub-agent or another session, when writing a retry brief after a failed
  attempt, or when a worker reports it is done. Writes a self-contained brief
  (objective, interfaces from dependencies, acceptance, area, do-not-modify,
  budget), runs the worker in the task's worktree under its own coding run,
  and re-derives the result from git instead of the worker's report.
metadata:
  harnesskit:
    harness: multi
    phase: worker
    gates: [task.scope, task.acceptance]
    guards: [area-only]
    tools: [hk_status, hk_open, hk_call_tool, shell_run]
    version: 0.1.0
---

# Brief the worker: everything it cannot find

A worker starts cold, in a worktree, with only your brief. It cannot see the plan,
the other tasks or this conversation. After it returns, code ignores its account
and derives the files changed (`git diff base..HEAD`), the scope violations and
the acceptance exit code. Briefs fail on what they leave out; checks fail on what
the worker did, not on what it said.

## Steps

### 1. Locate the task

Call `hk_status(run_id)`. Read the task from `case.tasks` and its attempt number.
Its worktree is `.harness/worktrees/<run_id>/<task>-a<n>` on branch
`hk/<run_id>/<task>-a<n>`, created from the integration branch's head.
Done when: you have the worktree path and its base commit
(`git -C <worktree> rev-parse HEAD` before the worker starts).

### 2. Write the brief

Use `references/brief.md`. Include what the worker cannot find: the objective as
one outcome, the exact interfaces it consumes from merged dependencies (names,
signatures, paths), the acceptance command, `area`, `do_not_modify`, the budget,
and on a retry the last failure verbatim plus the supervisor's revised objective.
Done when: a fresh agent holding only the brief and the worktree could start
without a question.

### 3. Dispatch in the worktree

Start the worker with a fresh context (a sub-agent or a separate session) whose
working directory is the worktree. It opens its own run there:
`hk_open("coding", {"task": "<brief>"})`, so specify, implement and their gates
apply to its change. One worker per task; parallel only for tasks with no
dependency path.
Done when: the worker's coding run reached `succeeded` or `failed`, read from its
own `hk_status`.

### 4. Check the artifacts

```sh
node scripts/scope-check.mjs <worktree> <base> '<area,...>' '<do_not_modify,...>' '<acceptance_command>'
```

It lists every changed file, flags files outside `area` or inside
`do_not_modify`, and runs the acceptance command in the worktree.
Done when: it exits 0: at least one file changed, no violation, acceptance exit 0.

### 5. Hand the attempt to the merge

Report the attempt to the multi run (`hk_call_tool(run_id, "task_submit",
{"task_id": "<task>"}, request_id)` in host mode; the code phase picks it up in
embedded mode). The server repeats step 4 itself, then merges. Call
`hk_verify(run_id)` to read the `task.scope` and `task.acceptance` verdicts.
Done when: `case.runs` has this attempt with `violations: []` and
`acceptance_exit: 0`; then follow `multi-integrate-merge`.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Worker asks a question | Brief missing context | Answer it, then add the answer to the brief template for the next tasks |
| `VIOLATION <file> is outside the task area` | Drive-by edit or a needed file the plan missed | Revert that file in the worktree (`git -C <wt> checkout <base> -- <file>`); if the task truly needs it, record that for the supervisor's revised objective |
| `acceptance exit` non-zero | Slice not done, or acceptance needs a dependency not merged | Re-brief with the failing output; check `depends_on` is merged into the integration branch |
| `changed: 0 file(s)` | Worker committed nothing | Read its coding run's `case.result`; a run that ended `failed` goes to the supervisor with its `reason` |
| Worker's coding run `failed` | Its own gates (spec, implementation) exhausted | Pass the child's `reason` and last gate feedback to `multi-integrate-merge` step 5 as the failure |
