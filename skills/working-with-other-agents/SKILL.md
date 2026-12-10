---
name: working-with-other-agents
description: "Coordinate with other agents working in the same project through the shared memory and the board. Use when several agents or teammates may be changing the same repository."
---
# Working with other agents

The harness shares one memory and one board between every agent in the project.

- **At the start,** read what the brief says other agents hold and posted. Do not change a file
  another agent holds; pick other work, or ask with `board_post` (kind `question`).
- **Before a multi-file change,** `board_claim` the files or a glob (`src/billing/**`) with a
  note on what you are doing. Editing a file holds it for you anyway.
- **When you learn something the next agent needs** (how the tests run, a root cause, a trap),
  save it with `memory_note`: one statement, with the files it is about. It becomes shared once
  another run confirms it or a person accepts it.
- **When a recalled item helped or misled you,** say so with `memory_feedback` and its id.
- **When you finish,** `board_release` what you claimed and post a `status` if others wait on you.

Done when: nothing you hold is left claimed after your work, and anything worth keeping is saved.
