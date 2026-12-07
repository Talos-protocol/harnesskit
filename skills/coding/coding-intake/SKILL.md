---
name: coding-intake
description: >-
  Start a HarnessKit coding run and classify the task before any code changes.
  Use when given a bug to fix, a feature to add, a refactor or other code
  change to make through HarnessKit, or when a coding run is in its intake
  phase. Opens the run, reads the detected test command and baseline, and
  submits a checkable intake: type, requirements, mentioned files, intent and
  recorded assumptions. The type picks the path: bugs get a failing spec first.
metadata:
  harnesskit:
    harness: coding
    phase: intake
    gates: [intake.mentioned-files-exist]
    guards: [read-only]
    tools: [hk_open, hk_status, hk_submit, code_list, code_search, code_view]
    version: 0.1.0
---

# Intake: classify, then let the type pick the path

Intake decides the run's shape. `bugfix` goes to `specify` (a failing test)
before `localize`; `feature` and `refactor` localize first, then specify; `other`
gets no spec. Everything you write here is what reviewers later judge the change
against. Read only; change nothing.

## Steps

### 1. Open the run

Call `hk_open("coding", {"task": "<the task, verbatim>"})`, or `hk_status(run_id)`
if one is open. Opening runs the bootstrap: test and lint commands, the baseline
test result, a repository map.
Done when: `label` is `intake` and you have `case.commands.test` and
`case.baseline.exit_code`.

### 2. Classify the task

`bugfix` (behaviour is wrong today), `feature` (new behaviour), `refactor`
(same behaviour, new structure), `other` (docs, config, chores). Tie-breakers
and each type's path: `references/types.md`.
Done when: you can quote the words in the task that make it that type.

### 3. Write checkable requirements

Each requirement is one statement a test or a command can check:
"`slugify('Ünïcode Title')` returns `unicode-title`", not "handle Unicode".
Done when: every requirement could become one assertion.

### 4. List the mentioned files

Files the task names or clearly implies, confirmed with `code_list` or
`code_search`. A file the task wants created goes in `requirements`, not here.
Unfamiliar repository: load `coding-explore-codebase`.
Done when: every path in `mentioned_files` exists.

### 5. State intent and assumptions

`intent`: what success looks like to the person who asked, in one sentence.
`assumptions`: every gap you filled to proceed, each one decision a reviewer could
reverse ("keep the old flag as an alias"). Record them and proceed; a question to
the user is only for an irreversible or product-direction choice.
Done when: no requirement depends on a choice missing from `assumptions`.

### 6. Submit the intake

Rate `difficulty`: `low` (one or two files, obvious approach), `medium`, `high`.
Call `hk_submit(run_id, {"task_type", "summary", "requirements",
"mentioned_files", "difficulty", "intent", "assumptions"}, request_id)`.
Done when: status is `accepted` and `label` is `specify` (bugfix) or `localize`.

## If a step fails

| Signal | Cause | Recovery |
|---|---|---|
| `case.commands.test` is null | No test command detected | Reopen with `hk_open("coding", {"task", "commands": {"test": "<cmd>"}})` in a new run, or record "no test command" as an assumption |
| `case.baseline.exit_code` is non-zero | The suite already fails | Note the failing tests as an assumption; the implementation gate then skips the full-suite check |
| `hk_submit` status `rejected` | Missing field or bad enum | Send all seven fields; `task_type` and `difficulty` from the listed values |
| A mentioned file does not exist | Planned, renamed or misspelt | Search for the symbol it should hold; move planned files to `requirements` |
| The task mixes a bug and a feature | Two tasks | Classify by the part that must land first (usually the bug) and put the other in `assumptions` as out of scope |
