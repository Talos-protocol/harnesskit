# coding-tasks changelog

Task additions, removals or changes to hidden tests invalidate comparisons across versions.

## 0.1.0 — 2026-12-07

Initial suite: 8 small JavaScript repositories (node:test), graded by hidden tests run in a fresh copy of the final workspace (`exec` grader, TAP counts; a run with zero hidden tests passing never passes).

| Task | Split | Kind |
|---|---|---|
| fix-add-sign | dev | bugfix |
| slugify | dev | feature |
| extract-compute-tax | dev | refactor (two files) |
| range-exclusive-end | test | bugfix, edge cases |
| parse-duration-sum | test | bugfix |
| chunk-validate-size | test | bugfix, validation |
| median-numeric | test | bugfix (two defects) |
| lru-cache | test | feature (class) |

Sanity at release: oracle 8/8, null 0/8.
