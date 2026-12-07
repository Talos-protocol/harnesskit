---
name: handoff
description: >-
  Hand a HarnessKit run to another agent or a later session without losing
  judgement. Use when stopping with a run still active, when the context
  budget is nearly spent, when passing a phase to a teammate, or when a user
  says pause, hand off, or pick this up later. Writes handoff.md in the run
  directory: facts generated from the journal, plus what only you know (the
  hypothesis, what was ruled out, the next action).
metadata:
  harnesskit:
    harness: shared
    gates: []
    guards: []
    tools: [hk_status, hk_verify, shell_run]
    version: 0.1.0
---

# Handoff

The journal already holds the **facts** (phases, gates, case fields); a handoff
adds the **judgement** the journal cannot hold. The next agent reads it with
`status-recovery`, so it lives with the run: `.harness/runs/<run_id>/handoff.md`.

## Steps

### 1. Generate the facts

```sh
node skills/shared/handoff/scripts/handoff-facts.mjs "$PWD" <run_id> \
  > .harness/runs/<run_id>/handoff.md
```

It writes the timestamp, entries with attempt counts, gate verdicts, case fields
set and the work tree status, all from the journal and git.
Done when: `handoff.md` exists and its gate list matches `hk_status.gates`.

### 2. Leave the tree consistent

Finish or revert any half-made edit, then call `hk_verify(run_id)`.
Done when: `hk_verify` returns `ok: true` and every uncommitted file in the
facts section is one you intend the next agent to keep.

### 3. Write what you were doing

Append `## Doing`: the phase skill and the step number you were on, and the
current hypothesis or plan in two to four lines. Point at artifacts by path or
case field (`case.root_cause[0]`, `src/cache.ts:88`); copy none of them.
A filled example of steps 3-5 is in `references/template.md`.
Done when: a reader can name the skill and step to load without asking.

### 4. Write what was ruled out

Append `## Ruled out`: each path you tried and dropped, with the command you ran
and the result that ruled it out. This is the part a fresh agent would otherwise
repeat.
Done when: every item carries a command (or tool call) and its observed result.

### 5. Write the next action

Append `## Next action`: one concrete first move, as an `hk_*` call with its
arguments or a shell command, and what result to expect. Then
`## Open questions`: decisions that need a human, each with your recommendation.
Done when: the next action runs as written, with no other context.

### 6. Redact and leave the run open

Replace every secret, token and personal datum in the file with `<REDACTED>`.
Leave the run **active**: `hk_finish` would end it as abandoned. Tell the user
the handoff path.
Done when: a grep for `Bearer|token|password|sk-` in `handoff.md` finds only
`<REDACTED>`, and `hk_status` shows `state: active`.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `handoff-facts.mjs`: no journal | Wrong repo root or run id | Get the id from `status-recovery`'s `find-run.sh`, pass the worktree root as the first argument |
| Facts gate list differs from `hk_status` | A request completed after the journal was read | Regenerate step 1 after the in-flight request returns |
| `hk_verify` fails | A protected file is changed | Restore it from `refs/harnesskit/<run_id>/spec`; record the attempted change under Ruled out |
| You cannot state a next action | The phase is blocked on a decision | Make the next action "ask the user" with the question and your recommended answer, under Open questions |
| The run already ended | Handoff is a summary, not a resume point | Write only Doing and Ruled out, and report the end state and `reason` |
