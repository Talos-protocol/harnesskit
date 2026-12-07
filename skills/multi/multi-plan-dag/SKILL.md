---
name: multi-plan-dag
description: >-
  Plan a multi-agent coding goal as a DAG of vertical slices with typed
  inputs, disjoint file ownership, acceptance commands and budgets. Use when a
  goal spans several independent changes, when starting a HarnessKit multi
  run (decompose phase), when splitting work across parallel agents or
  worktrees, or when a DAG was rejected. Checks the DAG locally (references,
  cycles, overlapping areas, acceptance commands that already pass) and
  submits it with a global acceptance command.
metadata:
  harnesskit:
    harness: multi
    phase: decompose
    gates: [dag.valid, dag.acceptance-red]
    guards: [no-tools]
    tools: [hk_open, hk_status, hk_submit, shell_run]
    version: 0.1.0
---

# Plan the DAG: slices that merge

Each task becomes one worker in its own worktree, then a merge into the
integration branch gated by its acceptance command and the global one. A plan
merges cleanly when each task is a **vertical slice** with its own check, every
consumed interface is a declared dependency, and tasks that may run in either
order own **disjoint** files. The server rejects a DAG with every problem listed.

## Steps

### 1. Open the run

Call `hk_open("multi", {"goal": "<verbatim>"})`, or `hk_status(run_id)`.
Done when: `label` is `decompose`.

### 2. Cut vertical slices

Each task delivers one user-visible behaviour end to end, touching two or three
files, with one `acceptance_command` that passes only when it is done. A slice
like "all models first" has no check of its own; cut across layers instead.
Fewer, well-bounded tasks beat many small ones.
Done when: each task's acceptance command exercises that slice's behaviour.

### 3. Wire the typed inputs

When a task consumes another's output (a function, a file, a schema), add the
producer to `depends_on` and name the exact interface in the consumer's
objective: `uses RateLimiter.take(key): boolean from task limiter`.
Done when: every interface an objective mentions comes from a task in its
`depends_on`, or already exists in the repo.

### 4. Assign file ownership

`area`: the narrowest globs the task may change. `do_not_modify`: shared files
it must leave alone (lockfiles, CI, public API files, sibling areas). Two tasks
with no dependency path between them must have disjoint areas; give a shared
registry (`src/routes/index.ts`) to one task and make the other depend on it.
Done when: no file can be written by two tasks that may run in either order.

### 5. Set the budgets

`mechanical: true` only for mechanical work (renames, boilerplate, generated
stubs): it routes to the cheaper worker tier, reviewed by the main tier. Each task
gets up to two attempts; a dropped task drops its dependents. Field mapping to
per-node budgets (`maxSteps`, `maxCostUsd`, `deadlineMs`): `references/fields.md`.
Done when: every `mechanical` flag has a one-line reason.

### 6. Write the global acceptance

One command, run on the integration branch after each merge and at the end, that
proves the goal: usually the full test suite plus the goal's end-to-end check.
Record open choices in `assumptions`.
Done when: the command fails on today's tree for the goal's reason.

### 7. Check the DAG locally

Save `{"tasks", "global_acceptance", "assumptions"}` as `dag.json` and run:

```sh
node scripts/dag-check.mjs dag.json --red
```

`--red` runs each acceptance command on today's tree: one that already passes
cannot tell done from not done.
Done when: it prints `dag ok`.

### 8. Submit the DAG

Call `hk_submit(run_id, {"tasks": [...], "global_acceptance": "...", "assumptions": [...]}, request_id)`.
Done when: status is `accepted` and `case.tasks` holds your tasks.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Rejected: `ownership conflict: tasks a and b ...` | Overlapping areas, no dependency path | Make one depend on the other, merge them, or narrow the globs until disjoint |
| Rejected: `dependency cycle: a -> b -> a` | Mutual consumption | Extract the shared interface into its own task both depend on |
| Rejected: `depends on unknown task` | Typo or case mismatch | Ids are case-sensitive; use the exact id (the feedback suggests near matches) |
| `dag-check --red`: acceptance already passes | The check does not test the slice | Point it at the new behaviour (a new test file path, a CLI flag that does not exist yet) |
| A slice needs more than three files | Slice too thick | Split by behaviour (store, then show, then sort), each with its own check |
| Rejected: `id must be 1-64 letters ...` | Ids become branch names | Use `[A-Za-z0-9_-]`, starting with a letter or digit |
