# 19 — Loop v2: decision points, and the lab that chose them

Status: **Built** (2026-12-08) · Covers: `ts/src/kernel/decisions.ts`, the `adaptive` strategies of research and triage (0.7.0), `evals/experiments/lab-loop-v2*.json`

Loop v2 changes where the loop decides, not the tools or the model. Before it
was adopted, a paired lab on Modal tested it against the 0.6.0 loop: 384 runs
in two rounds, one open model (Qwen3-Coder-30B-A3B on vLLM), the same tasks
and the same GPU for both arms, stratified by difficulty and complexity. What
survived the lab is what this version ships; two ideas that failed were
removed. Lab spend: $4.31.

## 1. Decision points

`kernel/decisions.ts` defines the small, bounded choices a run makes that are
not the task itself, as typed points:

| Point | Observation | Decision | Asked by |
|---|---|---|---|
| `step` | phase, step, max steps, calls by tool, errors | `continue` or `nudge(text)` (appended to the step's last tool result, after the cached prefix) | the loop (`LoopAssist.step`) |
| `gate` | phase, gate, attempt, max attempts, gate evidence (`kind`) | `retry` in the same conversation, or `accept(reason)` | the kernel, when a gate fails |
| `attempt` | phase, attempts, confidence, failed checks, non-answer | `stop` or `fresh_attempt(reason)` | recipes (`s.decide`) |

A recipe names its `Decider` with `decisions: (input) => Decider`. Today it is
`RuleDecider` (rules as data). A learned System 1 model (Jev, Kev or our own
classifier) implements the same `decide(point, obs)` and replaces one
constructor; returning `undefined` keeps the kernel's default for that point,
so a model can take over one point at a time. Every decision is a journaled
activity (`decide.<point>`, with the decider's id and the observation): replay
reads the recorded choice, and the journal joined with graded outcomes is
training data for a learned decider.

Also new in the kernel: batched stubbing of old tool results
(`context.clearBatch`, per-input settings with `context.forInput`), a submit
`repair` hook that runs after generic coercion and before the schema check,
and `run_conditions` for lab experiments that reuse an earlier bare arm.

## 2. What changed in each recipe

| Recipe | Change | Evidence that motivated it (doc 18 and the lab) |
|---|---|---|
| research | A non-answer ("not specified") gets one corrective message; an empty answer is never accepted | All 10 non-answers in the 12-08 round were wrong |
| research | Quotes that do not verify are accepted without a same-conversation retry; the case records the support level | 18 gate blocks in 132 runs: retries saved none |
| research | Claims sent as a list of strings are kept as unverified claims (`repair`) | 9 of 48 runs in each arm had the submission rejected; one run failed on it |
| triage | Localization pre-pass: 10 files ranked by BM25 over paths and defined names, plus files the issue names (`recipes/triage/localize.ts`) | Offline on 56 tasks: gold at rank 1 in 21, top 10 in 43, 0.12 s |
| triage | No reproduction step; package installs are denied by a guard | 89 of 216 Python runs failed on a missing module; 38 commands tried pip |
| triage | One corrective retry when a check fails, then the triage is accepted | Gate: 0 saves; a third failure ended the run with no answer |
| triage | Step nudges at steps 10, 16, 22, 28 | 47–79% of tokens came after the answer was in view |
| triage | Old tool results stubbed after 10 turns, in batches of 8 | Rolling stubs break the provider's prefix cache every turn |
| both | Search skips `.harnesskit/` | About 2% of search hits were harness files |
| evals | vLLM reports cached prompt tokens (`--enable-prompt-tokens-details`) | Raw token counts hid that 64–90% of prompt tokens are cache hits |

## 3. The lab

| Round | Benchmark | Tasks (strata) | Arms | Runs |
|---|---|---|---|---|
| 1 | MuSiQue-Ans | 48: 14 easy, 18 medium, 16 hard; 2/3/4 hops | 0.6.0 vs all research changes, incl. nudges and fresh attempts | 96 |
| 1 | SWE-bench Lite localization | 24: 9 easy, 9 medium, 6 hard; 9 repos | 0.6.0 vs triage changes | 48 |
| 2 | MuSiQue-Ans | 96 (round 1's 48 + 48) | 0.6.0 vs revised research changes | 192 |
| 2 | SWE-bench Lite localization | 24 new (7 never run before) | 0.6.0 vs triage changes (unchanged) | 48 |

Difficulty comes from the 12-08 round on the same model (easy = the plain loop
and 0.6.0 both right, medium = one, hard = neither). Each task runs both arms
back to back in one shard. Memory is frozen and empty in both arms.

### Results

| Experiment | Pairs | 0.6.0 | v2 | v2 only / 0.6.0 only | p (McNemar, two-sided) |
|---|---|---|---|---|---|
| Research, round 1 | 48 | 50.0% | 41.7% | 2 / 6 | 0.29 |
| Research, round 2 (shipped) | 96 | 42.7% | 44.8% | 9 / 7 | 0.80 |
| Triage, both rounds (shipped) | 48 | 72.9% | 79.2% | 5 / 2 | 0.45 |

| Triage, 48 pairs | 0.6.0 | v2 | v2 lower on |
|---|---|---|---|
| Steps per task | 26.1 | 17.0 | 43 of 47 |
| Uncached prompt tokens | 94.4k | 19.0k | 48 of 48 |
| All tokens | 264k | 202k | 33 of 48 |
| Wall seconds | 156 | 106 | 38 of 48 |

Research total tokens and steps are level (54k vs 53k; 9.1 vs 8.9 steps).

### Noise

The same code run twice changes the result on 12–29% of tasks at the model's
default sampling (temperature 0.7): research 0.6.0 differed on 10 of 48 tasks
between the two lab rounds, triage 0.6.0 on 24% of tasks against 12-08. Proving
a 5-point accuracy change at this noise takes about 400–600 pairs, or several
trials per task. The cost results hold in sign tests (p ≤ 0.013); the accuracy
results are directions, not findings.

### Removed after round 1

- **Fresh attempts of the same model with a vote.** Triggered on 15 of 48
  tasks; in 15 of 15 the new attempts repeated the first answer, so the vote
  changed nothing, at 132k tokens against 80k for 0.6.0 on those tasks.
  Attempts of one model are not independent; diversity must come from another
  model or another starting source. The `attempt` point stays for that.
- **Step nudges in research.** On the 22 nudged tasks 0.6.0 was right on 9 and
  v2 on 4, and v2 runs took 3.4 more steps. Nudges stay in triage, where steps
  fell by 9.

## 4. Not shown by the lab

- Accuracy at the ±5-point scale (see Noise).
- Which triage change did the work: the package was tested as a whole.
- Coding, the multi-agent recipe and frontier models: not tested.
- Memory: off in effect in both arms.

## 5. Reproduce

The lab ran on branch `lab/loop-v2` at `f5de7b7` (round 1) and `7b8a4d5`
(round 2), where the strategies were `adaptive` (0.6.0) and `adaptive2` (v2).
At 0.7.0 `adaptive2` is folded into `adaptive`, so the lab experiment files
record what ran and are rerun from those commits:

```sh
git checkout 7b8a4d5
uvx --from modal python evals/modal/run.py deploy
uvx --from modal python evals/modal/run.py launch lab-loop-v2b-research-modal --shards 8
uvx --from modal python evals/modal/run.py merge lab-loop-v2b-research-modal
```

Results and trial records: `evals/experiments/results/lab-loop-v2*/`.
