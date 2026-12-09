# Release gate: INCOMPLETE

Criteria: `evals/release/criteria.json` (release-1)

## Tier A (offline)

| Check | Status | Value | Detail |
|---|---|---|---|
| components_regression | ✅ pass | 0 | regression check: OK (19 metrics compared with evals/results/latest.json) |
| grader_sanity | ✅ pass | 170 | oracle resolves and the empty answer fails on all 170 plucked tasks |
| suite_fresh | ✅ pass | 105 | suite.json is current |
| engine_localization_floor | ✅ pass | 0.833 | engine locate Acc@5 on the holdout triage tasks (min 0.75); Acc@1 0.6 |

## Tier B (release runs)

| Check | Status | Value | Detail |
|---|---|---|---|
| research: recorded | … missing | 0 | no trials recorded for release-1-research-modal |
| triage: recorded | … missing | 0 | no trials recorded for release-1-triage-modal |
| coding: recorded | … missing | 0 | no trials recorded for release-1-coding-modal |
| multi: recorded | … missing | 0 | no trials recorded for release-1-multi-modal |
| hard checks: false rejections | … missing | None | no release journals fetched yet |
| pooled: no harm | … missing | None | no release runs recorded |
| pooled: lift | … missing | None | no release runs recorded |

## Per harness

| Harness | Tasks | Bare | Harnessed | Delta (90% CI) | pass^2 bare → harnessed | Token ratio |
|---|---|---|---|---|---|---|
| research | — | — | — | not run | — | — |
| triage | — | — | — | not run | — | — |
| coding | — | — | — | not run | — | — |
| multi | — | — | — | not run | — | — |
