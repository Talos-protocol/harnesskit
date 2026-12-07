# Phase map: label to skill

Read in steps 4 and 6. `label` comes from `hk_status`; per-item labels carry a
suffix (`research.w1.q2`, `supervise.t3.2`, `review.skeptic`).

| Harness | Label | Skill | Case field it fills |
|---|---|---|---|
| coding | `intake` | `coding-intake` | `intake` |
| coding | `specify` | `coding-specify` | `spec` |
| coding | `localize` | `coding-localize` (with `coding-explore-codebase`) | `localization` |
| coding | `implement` | `coding-implement` | `implementation` |
| coding | `review.skeptic`, `review.architect`, `review.minimalist` | `coding-review` | `reviews` |
| coding | code phases `protect`, `finalize`, `commit` | `verification-before-done` | `result` |
| triage | `dedupe` | `triage-dedupe` | `dedupe` |
| triage | `reproduce` | `triage-reproduce` | `repro` |
| triage | `observe` | `triage-observe` | `observe` |
| triage | `root_cause` | `triage-root-cause` | `root_cause` |
| triage | `classify` | `triage-classify` | `decision`, `grounding` |
| research | `scope`, `plan` | `research-decompose` | `scope`, `plan` |
| research | `research.w<n>.<id>` | `research-search`, then `research-read-and-quote` | `claims`, `waves` |
| research | `gaps.w<n>` | `research-cross-check` | `contradictions` |
| research | `write` | `research-synthesise-with-citations` | `report`, `citation` |
| multi | `decompose` | `multi-plan-dag` | `tasks`, `global_acceptance` |
| multi | worker task (a child coding run) | `multi-brief-worker` | `runs` |
| multi | `supervise.<task>.<n>` | `multi-integrate-merge`; on a merge conflict `multi-resolve-conflicts` | `supervisor_log`, `dropped` |

Coding's phase order: `intake`, then `specify` (bugs) or `localize`, then the other,
then `implement`, review lenses, `finalize`, `commit`. A rejected commit hook sends
the run back to `implement` with the hook output as its brief.
