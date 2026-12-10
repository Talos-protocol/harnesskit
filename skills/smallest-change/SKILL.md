---
name: smallest-change
description: "Keep a code change to what the task asks for. Use when implementing a fix or feature in an existing repository, especially with a small or cheap model."
metadata:
  harnesskit:
    harness: solve
---
# The smallest change that does the task

Reviewers and the harness's regression check both punish extra changes. Unasked refactors are
the most common way a correct fix gets rejected.

## Rules

- Change the function the task is about. Do not rename, reformat or reorder code around it.
- Keep public signatures unless the task says to change them.
- Never edit or delete existing tests to make them pass. If a test looks wrong, say so in the
  `submit` summary instead.
- Do not add dependencies, files or configuration the task does not mention.
- Match the file's style: indentation, quotes, naming, error handling.

## Before you submit

Run `shell` with `git diff --stat`. Every changed file should be one the task needs. Undo
anything else with `fs_edit`.

Done when: the diff touches only what the task needs and the tests the brief named pass.
