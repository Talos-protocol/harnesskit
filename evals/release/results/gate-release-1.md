# Release gate: NO-GO

Criteria: `evals/release/criteria.json` (release-1)

## Tier A (offline)

| Check | Status | Value | Detail |
|---|---|---|---|
| components_regression | … missing | None | skipped (--skip-components) |
| grader_sanity | ✅ pass | 170 | oracle resolves and the empty answer fails on all 170 plucked tasks |
| suite_fresh | ✅ pass | 105 | suite.json is current |
| engine_localization_floor | ✅ pass | 0.833 | engine locate Acc@5 on the holdout triage tasks (min 0.75); Acc@1 0.6 |

## Tier B (release runs)

| Check | Status | Value | Detail |
|---|---|---|---|
| research: recorded | ✅ pass | 160/160 | graded trials / pre-registered trials |
| research: infrastructure errors | ✅ pass | 0.0 | 0 of 160 trials (max 0.02) |
| research: no harm | ❌ fail | -0.1625 | delta -0.0875 (90% CI (-0.1625, -0.0125)), lower bound must be >= -0.1 |
| research: reliability pass^2 | ✅ pass | -0.1 | pass^2 bare 0.475 harnessed 0.375 over 40 tasks with 2 trials |
| research: runs ended failed | ✅ pass | 0.0 | 0 of 80 harnessed trials |
| research: support calibration | ✅ pass | {"verified": [0.484, 64], "partial": [0.438, 16]} | resolve rate (trials) per support label; verified should resolve at least as often as unverified |
| research: token ratio | ✅ pass | 0.305 | harnessed / bare mean tokens per trial (warn > 1.5, fail > 2.5) |
| triage: recorded | ✅ pass | 120/120 | graded trials / pre-registered trials |
| triage: infrastructure errors | ✅ pass | 0.0 | 0 of 120 trials (max 0.02) |
| triage: no harm | ✅ pass | -0.05 | delta 0.0333 (90% CI (-0.05, 0.1167)), lower bound must be >= -0.1 |
| triage: reliability pass^2 | ✅ pass | 0.067 | pass^2 bare 0.7 harnessed 0.767 over 30 tasks with 2 trials |
| triage: runs ended failed | ✅ pass | 0.017 | 1 of 60 harnessed trials |
| triage: support calibration | ✅ pass | {"verified": [0.817, 60]} | resolve rate (trials) per support label; verified should resolve at least as often as unverified |
| triage: token ratio | ✅ pass | 1.086 | harnessed / bare mean tokens per trial (warn > 1.5, fail > 2.5) |
| coding: recorded | … missing | 73/80 | graded trials / pre-registered trials |
| coding: infrastructure errors | ✅ pass | 0.0 | 0 of 73 trials (max 0.02) |
| coding: no harm | ✅ pass | -0.0278 | delta 0.0833 (90% CI (-0.0278, 0.1944)), lower bound must be >= -0.1 |
| coding: reliability pass^2 | ✅ pass | 0.167 | pass^2 bare 0.444 harnessed 0.611 over 18 tasks with 2 trials |
| coding: runs ended failed | ✅ pass | 0.0 | 0 of 36 harnessed trials |
| coding: support calibration | ✅ pass | {"verified": [0.65, 20], "partial": [0.562, 16]} | resolve rate (trials) per support label; verified should resolve at least as often as unverified |
| coding: token ratio | ❌ fail | 3.249 | harnessed / bare mean tokens per trial (warn > 1.5, fail > 2.5) |
| multi: recorded | … missing | 56/60 | graded trials / pre-registered trials |
| multi: infrastructure errors | ✅ pass | 0.0 | 0 of 56 trials (max 0.02) |
| multi: no harm | ❌ fail | -0.7143 | delta -0.5 (90% CI (-0.7143, -0.2857)), lower bound must be >= -0.1 |
| multi: reliability pass^2 | ❌ fail | -0.5 | pass^2 bare 0.5 harnessed 0.0 over 14 tasks with 2 trials |
| multi: runs ended failed | ❌ fail | 0.75 | 21 of 28 harnessed trials |
| multi: support calibration | ✅ pass | {"unverified": [0.0, 3], "verified": [0.059, 17], "partial": [0.0, 8]} | resolve rate (trials) per support label; verified should resolve at least as often as unverified |
| multi: token ratio | ❌ fail | 5.341 | harnessed / bare mean tokens per trial (warn > 1.5, fail > 2.5) |
| hard checks: false rejections | ✅ pass | 0.0 | 0 of 10 hard rejections were of right work; all rejections: 7 of 26 |
| pooled: no harm | ❌ fail | -0.1373 | delta -0.0784 over 102 tasks (90% CI (-0.1373, -0.0196)), lower bound must be >= -0.05 |
| pooled: lift | ❌ fail | -0.0784 | point estimate must be >= 0.0 |

## Per harness

| Harness | Tasks | Bare | Harnessed | Delta (90% CI) | pass^2 bare → harnessed | Token ratio |
|---|---|---|---|---|---|---|
| research | 40 | 0.562 | 0.475 | -0.0875 (-0.1625, -0.0125) | 0.475 → 0.375 | 0.305 |
| triage | 30 | 0.783 | 0.817 | 0.0333 (-0.05, 0.1167) | 0.7 → 0.767 | 1.086 |
| coding | 18 | 0.528 | 0.611 | 0.0833 (-0.0278, 0.1944) | 0.444 → 0.611 | 3.249 |
| multi | 14 | 0.536 | 0.036 | -0.5 (-0.7143, -0.2857) | 0.5 → 0.0 | 5.341 |
