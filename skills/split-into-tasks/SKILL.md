---
name: split-into-tasks
description: "Split a larger change into tasks several agents can do at the same time. Use when planning a team run: a migration, a feature across modules, a rename across a codebase."
metadata:
  harnesskit:
    harness: plan
---
# Split into tasks

## Rules

- **One concern per task,** small enough for one agent in one run.
- **Disjoint files** for tasks that can run together. Two tasks that must edit the same file
  either merge into one task or depend on each other.
- **Dependencies only where needed:** a shared type or interface first, its users after.
- **Self-contained task text:** each task says what to change, where, and how to know it is
  done (a test or a behaviour), because its agent sees only that task.
- **Models by difficulty** when you were told which exist: mechanical edits on the default
  model, a design decision on the stronger one.

Done when: every file the goal needs belongs to exactly one task, and no two independent tasks
share a file. Call `plan`.
