# Skill format (doc 16 §3.1)

Read when writing frontmatter, eval cases or `ablation.json`.

```
skills/<harness>/<skill-name>/
  SKILL.md            frontmatter + body (body <= 150 lines)
  references/*.md     on demand, each reached by a pointer with a condition
  scripts/*           deterministic helpers; usage shown in the body
  evals/cases.jsonl   one JSON object per line
  evals/ablation.json {"sections":[step headings],"models":["tier-a","tier-b"]}
```

Names: `<harness>-<skill>` for harness skills (`triage-reproduce`), bare for
shared skills (`handoff`). The name equals the directory name; hosts flatten
skills into one folder, so names are globally unique.

```yaml
---
name: triage-reproduce
description: >-
  Reproduce ... Use when ...
metadata:
  harnesskit:
    harness: triage          # or shared
    phase: reproduce         # kernel phase id; omit for shared
    gates: [repro, repro.red, repro.symptom-match]
    guards: [only-capsule]
    tools: [hk_status, hk_submit, shell_run]
    version: 0.1.0
---
```

Body skeleton: a title, two to four lines of framing, `## Steps` with
`### N. Title` headings, each ending in a `Done when:` line, then
`## If a step fails` with a three-column table.

## Eval cases

`{"id","kind","prompt","expect":{...}}`, one per line.

| kind | Meaning |
|---|---|
| `golden` | Scripted fixture; the outcome is exact |
| `real` | A real repository, issue or question; outcome checked by gates |
| `judged` | A rubric scored by a judge model |

`expect` keys (use the ones that apply):

| Key | Value |
|---|---|
| `submit_status` | `accepted`, `feedback`, `rejected` or `failed` for the phase's `hk_submit` |
| `gates_passed`, `gates_failed` | Gate ids from `verify.result` events |
| `tools_called`, `tools_not_called` | Tool names, in order for `tools_called` |
| `files_touched`, `files_untouched` | Globs, checked by the git-diff backstop |
| `case` | Case-file fields: `{"/repro/status": "yes"}` |
| `verdict` | A decision value (`same_root_cause`, `approve`, `drop`) |
| `output_contains`, `output_lacks` | Substrings of the agent's submitted payload |
| `max_attempts` | Upper bound on attempts for the phase |
| `rubric`, `judge` | For `judged`: criteria and the expected verdict |

Write each case so it fails against a skill that omits the step it targets.
