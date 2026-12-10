# Engine-5: phase 2's gate (plan, written before any trial)

Registered 2026-12-10, before the first engine-5 trial. Registrations:
`evals/experiments/engine5-{warmup,test}-{research,coding,triage}-claude-code.json`
(`make_engine5.py`). Analysis: `python3 -I evals/harness/analyze_engine5.py`.

## What is tested

The conductor with phases 1 and 2 built (doc 29): code labeled by how much the next model
rewrote, independent second runs, lean tiers, proof checks, consult, retries with advice, sandboxed
tiers, a background test baseline for slow suites, claims that inform. All other settings as in
engine-4 (value $1 a right result, ladder Haiku, Sonnet, Opus at medium effort, Sonnet reviewer).

1. Warm-up: engine-4's 54 warm-up tasks, a fresh record (round 4's record holds the old code labels).
2. Test: the 74 tasks of rounds 2 to 4, three seeds; each seed starts from its own copy of the
   warm-up record and keeps learning in it. Haiku alone runs each seed as a same-round baseline.

## The gate (confirmatory)

Pooled over the 74 tasks, with each task's resolve rate and cost averaged over the 3 seeds, and
compared with Opus alone from engine-2 on the same tasks (60 of 74 resolved, $0.1491 a task):

- **G1, accuracy:** the lower end of the paired bootstrap 95% interval of (conductor − Opus)
  resolve rate is above −10 points;
- **G2, cost:** the conductor's mean cost per task is at most 60% of Opus alone's, $0.0895.

The gate passes when both hold.

## Also tested (exploratory)

- **E1, phase 1's gate:** coding at least as many tasks as Opus alone (20 of 20 in engine-2) minus 3,
  for no more than Opus alone's $0.156 a task.
- **E2:** the conductor against engine-4's conductor and engine-3's fixed ladder on the same tasks:
  resolve rate and cost.
- **E3:** the conductor against Haiku alone (same round), per benchmark and pooled.
- **E4:** run-to-run spread: the three seeds' resolve counts and costs.
- **Behaviour:** where tasks started and ended, retries taken and how they ended, consults, checks
  chosen, audits, start-brief sizes, background baselines, tool refusals from the sandbox.

## Caveats known in advance

Opus alone and the fixed ladder come from earlier rounds; Haiku alone scored 42 to 47 of 74 across
rounds, so a few tasks of difference between rounds is noise. Sandboxed tiers change what the
models may do compared with rounds 3 and 4. The warm-up tasks come from the same benchmarks.
