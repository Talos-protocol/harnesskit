---
name: verify-before-submit
description: "Check a result against the task before submitting it. Use before calling submit, answer or report, and whenever you are about to say a task is done."
---
# Verify before submitting

The harness checks your result, but each failed check costs an attempt. Catch the obvious
problems yourself first.

## Steps

1. **Re-read the task** and list everything it asks for: each behaviour, example, format and
   edge case.
2. **Check each item against evidence you saw after your last change:** a test run, a query
   result, a passage. Not memory of what you intended.
3. **Check the format** the task asks for (an exact string, a number with a unit, a short span).
4. **Remove leftovers:** debug prints, scratch files, commented-out code.

Done when: every item on your list has evidence from after your last change. Then submit.
