---
name: localize-from-a-report
description: "Find the files a bug report or issue is about without changing anything. Use when triaging an issue, a stack trace or a failing behaviour to the code that must change."
metadata:
  harnesskit:
    harness: locate
---
# Localize from a report

## Steps

1. **Pull the anchors out of the report:** error messages (verbatim), function and class names,
   file names in stack traces, config keys, CLI flags, HTTP routes.
2. **Search for the anchors first,** most specific first: an exact error string beats a
   function name, which beats a topic word. Use `fs_search` for strings and `code_symbol` for
   names; `code_locate` ranks files for the report as a whole.
3. **Open the top candidates** with `fs_view` and find the line that produces the reported
   behaviour. A file that only mentions the term is not the cause.
4. **Prefer the cause over the symptom:** the function that computes the wrong value, not the
   one that prints it.

Done when: you have opened the first file you report and can name the function in it that must
change. Call `report` with the most likely file first (up to five) and one sentence on why.
