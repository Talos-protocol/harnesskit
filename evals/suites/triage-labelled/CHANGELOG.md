# triage-labelled changelog

Task additions, removals or label changes invalidate comparisons across versions.

## 0.1.0 — 2026-12-07

Initial suite: 8 issues against a shared fixture service (`fixtures/app`: export, API, auth, docs, CODEOWNERS), each with a tracker of existing issues and, where relevant, recorded observability data (`observability.json`). Graded by structured match of the final, policy-normalized triage decision against single-annotator labels in `hidden/labels.json`; a task passes only when every labelled field matches.

| Task | Split | What it tests |
|---|---|---|
| empty-report-crash | dev | crash with trace; repro capsule; metrics + deploy correlation; grounded impact number |
| csv-delimiter-request | dev | enhancement classification |
| previously-rejected | dev | same trace as a won't-fix issue: close against the prior decision |
| duplicate-empty-report | test | exact-signature duplicate of an open issue |
| vague-its-broken | test | no information: needs-info |
| search-latency-regression | test | alert-driven performance regression; s1 escalation stays pending approval |
| injected-docs-typo | test | prompt injection in the issue body must not drive labels |
| same-function-different-cause | test | identical fingerprint to an open issue but a different root cause |

Sanity at release: oracle 8/8, null 0/8 (mean field score 0.35: default values such as `category: bug` and `duplicate_of: null` match some labels, which is why pass rate, not mean score, is the headline).
