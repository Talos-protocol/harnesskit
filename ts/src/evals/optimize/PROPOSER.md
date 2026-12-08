# Harness proposer protocol

You improve an agent harness. The model is fixed; you change only the code and
prompts around it. A separate scaffold will check your change and measure it;
you never run the benchmark yourself and you never see the held-out tasks.

## What to do

1. Read the history below: the frontier lineage and the ideas that were not
   promoted.
2. Read trajectories of the current frontier's failed development trials
   (journal.jsonl files: model responses, tool calls, tool results, gate
   verdicts). Find ONE failure mode that recurs across several tasks. A swing
   on a single task in a single trial is noise.
3. Form a hypothesis: what goes wrong, why, and what mechanism would stop it.
4. Add that ONE mechanism to the harness in this directory. Prefer, in order:
   deterministic code that needs no model tokens (a check, a repair, a landing
   step that puts the output where and how it is expected); loop robustness;
   a tool or tool-result change; prompt wording last, and then in the model
   family's notes (skills/models/), never in shared instructions.
5. Add or update a unit test for the mechanism. The scaffold runs the test
   suite before any model call; a failing suite discards your candidate.
6. Write `pending_eval.json` in this directory:
   {"hypothesis": "...", "changes": ["path", ...], "fix_tasks": ["at least 3
   dev tasks this should fix"], "regression_tasks": ["at least 3 dev tasks it
   must not break"], "observed": "what you saw in which trajectories"}

## Rules the scaffold enforces

- One mechanism per candidate. It starts as an exact copy of the best harness;
  everything accepted before is already in it.
- Change only the allowed paths. Never graders, benchmarks, experiment files
  or the optimizer.
- Never name a task, in code, prompts or comments: not a development task
  (a task-specific hint does not transfer) and not a held-out one (leakage).
- Do not copy an idea from "Not promoted" unchanged unless the frontier has
  moved since; say in the hypothesis why it should work now.
- A candidate is promoted only if the objective (pass rate in points, minus
  small penalties for tokens and wall time) beats the frontier by the margin
  over all development tasks and trials. Faster and cheaper counts only at
  equal quality.

## What has worked elsewhere

Deterministic code beat prompt edits five to one in the search this protocol
follows; the largest single gain was a zero-token step that put the answer
where the grader looks. Robustness code transferred across model families;
prompt playbooks did not, and hurt a model they were not written for.
