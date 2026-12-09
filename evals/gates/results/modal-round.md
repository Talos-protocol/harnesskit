# Gate replay

Rounds: lab-loop-v2-research-modal, lab-loop-v2-triage-modal, lab-loop-v2b-research-modal, lab-loop-v2b-triage-modal, lift-aider-polyglot-python-adaptive-modal, lift-aider-polyglot-python-candidates-modal, lift-musique-ans-adaptive-modal, lift-swe-bench-lite-loc-adaptive-modal

## Per check

| Benchmark | Check | Rejection kind | Seen | Rejected | Rejected but right | Precision | Catch rate | Passed but wrong |
|---|---|---|---|---|---|---|---|---|
| musique | answer.supported | * | 494 | 91 | 24 | 74% | 24% | 217 |
| musique | answer.supported | non_answer | 29 | 29 | 0 | 100% | — | — |
| musique | answer.supported | unverified | 62 | 62 | 24 | 61% | — | — |
| polyglot | finalize.probes (soft) | * | 25 | 0 | 0 | — | 0% | 12 |
| polyglot | finalize.tests | * | 25 | 0 | 0 | — | 0% | 12 |
| polyglot | solution | * | 49 | 24 | 12 | 50% | 50% | 12 |
| polyglot | solution | unmapped_requirements | 1 | 1 | 0 | 100% | — | — |
| polyglot | solution | unmapped_requirements+model_tests_fail | 9 | 9 | 6 | 33% | — | — |
| polyglot | solution | unmapped_requirements+model_tests_fail+suite_fails | 1 | 1 | 0 | 100% | — | — |
| polyglot | solution | unmapped_requirements+suite_fails | 13 | 13 | 6 | 54% | — | — |
| swe-loc | investigation | * | 200 | 57 | 34 | 40% | 43% | 31 |
| swe-loc | investigation | duplicate | 44 | 44 | 30 | 32% | — | — |
| swe-loc | investigation | root_cause | 6 | 6 | 0 | 100% | — | — |
| swe-loc | investigation | root_cause_or_grounding | 7 | 7 | 4 | 43% | — | — |
| swe-loc | investigation.repro (soft) | * | 200 | 12 | 8 | 33% | 7% | 50 |
| swe-loc | investigation.repro (soft) | - | 12 | 12 | 8 | 33% | — | — |

## What rejections did to runs

| Benchmark | Runs | With a rejection | Helped (wrong→right) | Hurt (right→wrong) | Failed after a rejection | …of which a rejected attempt was right |
|---|---|---|---|---|---|---|
| musique | 422 | 75 | 3 | 0 | 1 | 0 |
| swe-loc | 154 | 32 | 4 | 1 | 3 | 1 |
| polyglot | 27 | 12 | 2 | 0 | 2 | 1 |

## Runs that ended failed, under the new policy (doc 22)

| Benchmark | Failed runs | No gate involved | Still failed (hard) | Submitted instead | …and right |
|---|---|---|---|---|---|
| musique | 2 | 1 | 0 | 1 | 0 |
| swe-loc | 3 | 0 | 1 | 2 | 1 |
| polyglot | 2 | 0 | 0 | 2 | 1 |
