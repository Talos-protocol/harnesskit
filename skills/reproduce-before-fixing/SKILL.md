---
name: reproduce-before-fixing
description: "Reproduce a reported bug with a failing test before changing code. Use when a task reports wrong behaviour (an output, an error, an edge case) in code that has tests."
metadata:
  harnesskit:
    harness: solve
---
# Reproduce before fixing

A fix you cannot see fail first is a guess. Weak and strong models both skip this step and then
"fix" the wrong thing.

## Steps

1. **Find the behaviour.** From the brief, open the function the task names with `fs_view`. If the
   brief did not show it, use `code_locate` with the words of the report.
2. **Write the smallest failing check.** Add one test next to the existing tests (same file
   pattern, same framework) that states the expected behaviour from the task, with the task's
   own example values.
3. **Run it and see it fail** with `shell`, using the test command the brief names. The failure
   must be the one the task describes, not an import error.
4. **Fix the code, not the test.** Change the implementation until the new test passes.
5. **Run the whole suite.** Tests that passed before must still pass.

Done when: the new test failed before your change and passes after it, and no other test
changed state. Then call `submit` with one sentence on the cause.

## If a step fails

- The test passes before any change: you reproduced something else. Re-read the task's
  example and compare it with what your test asserts.
- You cannot find a test command: say so in the summary; the harness's checks still run.
