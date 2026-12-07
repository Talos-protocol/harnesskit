---
name: coding-explore-codebase
description: >-
  Build a verified area map of unfamiliar code before intake or localization:
  domain terms, entry points, data flow, the analogous code and the tests that
  guard it. Use when a repository or module is new to you, when the task's
  terms do not match file names, in large repositories, or before splitting
  exploration across sub-agents. Read-only; produces a short map whose every
  path exists, for the localize submission.
metadata:
  harnesskit:
    harness: coding
    phase: localize
    gates: [localize.paths-exist]
    guards: [read-only]
    tools: [hk_status, hk_call_tool, code_list, code_search, code_view, shell_run]
    version: 0.1.0
---

# Explore the codebase: a map, not a tour

The output is an **area map** of at most 20 lines, every path verified, that
localize turns into hypotheses. Read selectively: each file you open should answer
a question on the map. In large repositories, push reading to sub-agents and keep
only their summaries.

## Steps

### 1. Learn the domain words

Read `GLOSSARY.md`, `CONTEXT.md`, `docs/adr/` or `ARCHITECTURE.md` if present, and
the repository map from the run brief (`hk_status`). Domain words here may differ
from their usual meaning; use the project's.
Done when: you can name the three to five top-level modules and what each owns,
in the project's own words.

### 2. Map the task's terms to code

For each identifier, error string, flag, route or domain word in the task, run
`git grep -n '<term>'` (or `code_search`). Try the glossary synonym when a term
has no hit.
Done when: every term maps to at least one `path:line`, or is marked `absent`.

### 3. Follow the data

From the entry point (CLI handler, route, exported function), follow the data to
where the behaviour lives, one hop of callers and callees at a time.
Done when: you can write `entry -> ... -> site` with `path:line` per hop.

### 4. Find the analogue

Look for the nearest existing feature or fix: same kind of change in a sibling
module (`git log --oneline -S'<similar symbol>'` helps).
Done when: you name one analogue with its path, or state there is none.

### 5. Find the guarding tests

Find the tests that import the site's module and the command that runs only them
(`node --test test/x.test.ts`, `pytest -q tests/test_x.py`).
Done when: that command runs and lists the tests.

### 6. Fan out when large

Above about 2k files or three unrelated modules, split steps 2-5 across
sub-agents, one **angle** each: entry points, data model, tests and history.
Ask each for at most ten lines with `path:line` pointers.
`references/fanout.md` has the brief template.
Done when: each angle returned a summary, or you did steps 2-5 yourself.

### 7. Write the area map

At most 20 lines: modules, term-to-path map, data flow, analogue, tests and
their command. Verify every path:

```sh
sh scripts/paths-exist.sh <every path in the map>
```

The same check runs as gate `localize.paths-exist` when localize calls
`hk_submit(run_id, ...)` with locations taken from this map.
Done when: the script exits 0 and the map is in your notes for the localize
submission (its locations and `related_tests`).

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| A term has no hit anywhere | Different vocabulary | Search the glossary synonym, the error's template without values, or the UI string |
| Too many hits (hundreds) | Common word | Search the exact phrase, restrict to source dirs (`git grep -n '<t>' -- 'src/**'`), or start from the entry point |
| Data flow breaks at dynamic dispatch | Registry, DI, events | Search where the handler is registered (`register(`, `on('<event>'`), then continue from there |
| Test command runs the whole suite | No per-file runner configured | Use the framework's filter flag (`--test-name-pattern`, `-k`, `-run`) |
| A sub-agent summary lacks pointers | Brief too open | Re-brief with the template's output format; discard pointer-free claims |
