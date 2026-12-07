---
name: multi-resolve-conflicts
description: >-
  Resolve a merge conflict between a task branch and the integration branch of
  a multi-agent run by re-briefing the task, never by hand-editing the
  integration branch. Use when the merge gate reports "merge conflict with the
  integration branch", in a supervise entry after a conflict, or when two
  parallel workers touched the same file. Lists the conflicting paths, finds
  the merged task that owns each, classifies the conflict, and submits a retry
  objective that builds on the merged change, or a drop.
metadata:
  harnesskit:
    harness: multi
    phase: supervise
    gates: [merge]
    guards: [integration-readonly]
    tools: [hk_status, hk_submit, shell_run]
    version: 0.1.0
---

# Resolve conflicts: re-brief, rebuild, re-merge

Each new attempt gets a fresh worktree from the **current** integration head, which
already holds the change that conflicted. So a conflict is resolved by a retry
whose objective says what is already there and how to build on it. A hand edit in
the integration worktree skips every gate; the merge stays the gate's job.

## Steps

### 1. Confirm the conflict

Call `hk_status(run_id)`. `label` is `supervise.<task>.<n>` and the brief's failure
reads `merge conflict with the integration branch`.
Done when: you have the task id, the attempt, and its branch
`hk/<run_id>/<task>-a<n>`.

### 2. List the conflicting paths

```sh
sh scripts/merge-preflight.sh hk/<run_id>/integration hk/<run_id>/<task>-a<n>
```

Done when: you have every `CONFLICT <path>` line.

### 3. Find who owns each path

For each path: `git log --oneline -n 5 hk/<run_id>/integration -- <path>`; the
merge commit `merge: <other> <title>` names the task that changed it. Check the
path against both tasks' `area` in `case.tasks`.
Done when: each path is mapped to the other task and marked inside or outside
this task's area.

### 4. Classify each conflict

**Build-on**: both tasks legitimately edit the file (a shared registry, a
dependency's interface). **Out of area**: this task wrote outside its area.
**Superseded**: the other task already did, or removed, what this task changes.
Patterns per class: `references/classes.md`.
Done when: every conflicting path has one class.

### 5. Write the revised objective

For build-on paths: what the other task changed (`json added
router.get('/export.json') at line 12 of src/routes/index.ts`), and that the new
attempt adds its own line next to it. For out-of-area paths: leave them
untouched, named explicitly. Keep the acceptance command unchanged.
Done when: the objective names every conflicting path and what to do with it,
and reads complete without the plan.

### 6. Submit the decision

Retry if any path is build-on or out of area; drop when every path is
superseded. Call `hk_submit(run_id, {"action", "reason", "revised_objective"}, request_id)`.
Done when: status is `accepted`; after the next attempt, `gates` shows `merge`
passed for this task.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `merge-preflight.sh` prints `CLEAN` | The integration branch moved since the gate ran | Retry with the same objective; note in `reason` that the base changed |
| `merge-tree failed` | git older than 2.38 | Use the scratch worktree in `multi-integrate-merge`'s scratch-merge reference |
| A path has no owning merge commit | Conflict with the run's base, not a task | Treat as build-on against the base; quote the base's current lines in the objective |
| Same conflict after a retry | The objective did not name the merged change | Quote the merged hunk (`git show <merge>:<path>`, the relevant lines) in the objective |
| Two tasks keep colliding on one file | Ownership the plan missed | Drop the later task with reason `needs to depend on <other>`, so a replan can serialise them |
