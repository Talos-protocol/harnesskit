---
name: writing-for-agents
description: >-
  Write or edit a document an agent executes: a HarnessKit SKILL.md, its
  references, an AGENTS.md or CLAUDE.md block. Use when creating a skill,
  changing a skill's steps or description, pruning a skill, or when a skill's
  evals regress. Produces gate-mapped numbered steps, eval cases written first,
  and a body that passes the skill linter.
metadata:
  harnesskit:
    harness: shared
    gates: []
    guards: []
    tools: [shell_run, code_view, code_edit]
    version: 0.1.0
---

# Writing for agents

A skill is a **process**, run the same way every time. Ours differ from public
skills in three ways: every step ends on a criterion a **gate** checks, every skill
ships **evals**, and every line earns its place against the model's default.
`references/sources.md` says what we took from whom and where we go further.

## Steps

### 1. Map each step to a gate

List the phase's gates, guards and submit schema from the recipe source
(`ts/src/recipes/<h>/` or `ts/src/harnesses/<h>/`). Write one line per step:
objective, the tool call that ends it, the gate or check that proves it.
Where no gate exists, name a dotted id (`repro.red`) and flag it as a request.
Done when: every planned step has a gate id or a named check you can run.

### 2. Write the evals first

Write `evals/cases.jsonl` before the body: at least 5 cases mixing `golden`
(scripted fixture, exact outcome), `real` (a real repo or issue) and `judged`
(a rubric). `expect` names **observables**: `gates_passed`, `submit_status`,
`tools_called`, `files_untouched`, `case`, `verdict`. Field list:
`references/format.md`.
Done when: each case would fail against a skill that skipped the step it tests.

### 3. Write the description

The description is the always-loaded **pointer**. Front-load the trigger verb,
then one clause per distinct branch, then what the skill produces. Cut synonyms
that rename one branch. Max 1024 chars; aim for 300-600.
Done when: the first five words say when to fire, and no branch appears twice.

### 4. Write the steps

One objective per step, as a `### N. Verb object` heading. Each step gives the
concrete command or `hk_*` call, then ends with a line starting `Done when:`.
Make the criterion **checkable** (an outside observer can tell) and
**demanding** (`every cited path exists`, not `paths listed`). For a gated step,
name the `hk_*` tool and the gate id. Use **leading words** the model already
owns (_red_, _tight_, _verbatim_, _load-bearing_) and repeat the word, never the
sentence. State the target behaviour; keep prohibitions for hard guardrails and
pair each with what to do instead.
Done when: every step has exactly one objective, one call, one `Done when:`.

### 5. Write the recovery table

End the body with `## If a step fails`: a table of signal, cause, recovery.
Signals are what the agent observes (`hk_submit` status `feedback` with
`exit_codes: [0,0]`, a guard denial text). Each recovery is a different action
with a reason: change the command, narrow the scope, record a finding.
Done when: no recovery cell says only "try again", and every `hk_submit` status
the step can return (`feedback`, `rejected`, `failed`) has a row.

### 6. Disclose reference

Keep in the body what every run needs. Move what only some runs reach (a ladder
rung, a schema, a lens) to `references/<topic>.md` behind a pointer that states
the condition: "Read the ladder reference when rung 1 cannot reach the bug".
Put deterministic work in `scripts/` (POSIX shell or Node, no dependencies) and
show its usage line, with the path relative to the skill directory
(`sh scripts/<name>.sh`, run from the repo root), in the step that runs it.
Done when: the body is at most 150 lines and every reference file has a pointer
with a condition.

### 7. Prune

Read each sentence and ask: does it change behaviour versus the default? Delete
whole sentences that fail: no-ops (`be careful`), restated environment
(`package.json` scripts), duplicates, exposition. Give the agent what it cannot
find itself: the gate's exact rule, the gotcha, the reason behind a convention.
Done when: every remaining sentence names a gate, a tool, a threshold, a gotcha
or a criterion. Checklist: `references/pruning.md`.

### 8. Lint and ablate

Run the linter on the skill directory:

```sh
node scripts/lint-skill.mjs skills/<h>/<skill>
```

Write `evals/ablation.json` with `sections` equal to the step headings (without
numbers) and `models: ["tier-a","tier-b"]`. The eval runner drops one section at
a time; a section whose removal changes no outcome on either tier is a no-op.
Done when: the linter exits 0 and `ts/test/skill-packs-structure.test.ts` passes.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| Linter: `step N has no "Done when:" line` | The step ends on an activity, not a state | Rewrite the last line as the observable state the activity produces |
| Linter: `body is N lines` | Reference sits in the body | Move the branch-only material to `references/` behind a conditional pointer |
| Linter: `references/<file> is not pointed at` | Orphaned reference | Point at it with its condition, or delete it if no branch needs it |
| A step has no gate and none can be written | The criterion is judgement | Keep it, make it demanding, and add a `judged` eval case for it |
| Ablation: removing a section changes nothing | The section is a no-op for both tiers | Delete it, or replace its leading word with a stronger one and re-ablate |
| Evals pass with the skill disabled | The cases test the model's default | Rewrite the cases around the gate's exact rule, which the default misses |
