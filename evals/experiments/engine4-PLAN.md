# Engine-4: the conductor (plan, written before any trial)

Registered 2026-12-10, before the first engine-4 trial. Registrations:
`evals/experiments/engine4-{warmup,test}-{research,coding,triage}-claude-code.json`
(`make_engine4.py`). Analysis: `python3 -I evals/harness/analyze_conductor.py`.

## Arms

| Arm | Where | What |
|---|---|---|
| conductor | engine-4 | the learning ladder on the 74 test tasks, after a warm-up of 54 fresh tasks (20 MuSiQue, 14 Polyglot, 20 SWE-bench Lite localization) in a store shared per benchmark; audits 10% (30% during warm-up); value $1 per right result |
| conductor-cold | engine-4 | the same engine and settings, a fresh store per trial: priors only |
| fixed ladder | engine-3 | haiku → sonnet → opus, every unproven result reviewed by Sonnet, no learning |
| Haiku alone | engine-4 and engine-3 | bare Claude Code, run again this round |
| Sonnet alone | engine-3 | bare Claude Code |
| Opus alone | engine-2 | bare Claude Code |

All on the same 74 tasks, one trial each, paired by task.

## Hypotheses

- **H1 (confirmatory, cost):** the conductor costs less per task than the fixed ladder, pooled over
  the 74 tasks. Paired bootstrap of the mean difference, one-sided, alpha 0.05.
- **H2 (confirmatory, accuracy):** the conductor is non-inferior to the fixed ladder in tasks
  resolved, margin 10 points, pooled: the lower end of the paired bootstrap 95% interval of
  (conductor − fixed ladder) is above −10 points.
- **H3 (exploratory):** learning helps: the conductor against conductor-cold, cost and resolve
  rate (paired bootstrap, McNemar).
- **H4 (exploratory):** the conductor against Opus alone, resolve rate (McNemar) and cost.
- **H5 (exploratory):** the conductor against Haiku alone (this round's) and Sonnet alone, resolve rate.
- Per benchmark, all of the above are reported as exploratory.

## Also reported

Where tasks started and ended, which checks the conductor chose and how often each was right
(graded per attempt for research and triage), audits, lessons given and saved and whether the
tasks that got them did better, and the conductor's learned table at the end of the warm-up
(`harnesskit models --json` on each store).

## Caveats known in advance

Cross-round comparisons (engine-3, engine-2) carry run-to-run noise: Haiku alone scored 42 then 46
of 74 across two rounds. The warm-up tasks come from the same benchmarks, which is the setting the
conductor is for (a project's tasks resemble each other) but is friendlier than a real project's
mix. The research warm-up has no tests, so its labels come only from escalations and audits.
