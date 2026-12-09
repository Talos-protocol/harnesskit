# 22 — Gate policy: measured checks, hard and soft failures, calibration

Status: **Built** (2026-12-09) · Covers: `ts/src/kernel/{harness,session}.ts`, `ts/src/verify/{failures,engine-checks}.ts`, `ts/src/memory` (checks, facts), the coding, triage and research recipes, `cli memory calibrate`, `evals/gates/replay.py` · Builds on: doc 15 (kernel), doc 17 (adaptive harness), doc 18 (field report), doc 19 (loop v2 decisions), docs 20–21 (engines)

Doc 18 found that the harness judged correct work with evidence it never checked (tests the model
wrote, reproductions it claimed, paths it typed) and treated every failed check as fatal. This doc
records how that was measured, and the policy that replaced it:
1. replay the journals against the benchmarks' answers;
2. split hard and soft failures, and add an inconclusive result;
3. check the model's tests before trusting them;
4. use the engines for precise diagnosis;
5. escalate with a classified action, and let memory calibrate the checks over time.

## 1. Measure first: replaying the journals

`evals/gates/replay.py` reads every `verify.result` in a benchmark round's journals. For each one
it finds the submission the gate judged and grades it with the benchmark's own grader, offline and
without a model:
- MuSiQue: exact match against the answer and its aliases.
- SWE-bench Lite: whether the top-ranked file is in the gold patch.
- Polyglot: the hidden unittest suite, run on the solution file as it stood at that moment. The
  file is rebuilt from the journaled `code_create` and `code_edit` calls.

A rejection of work that was right is a **false rejection**. Each check gets two numbers:
- **precision**: rejections of wrong work ÷ all of its rejections;
- **catch rate**: rejections of wrong work ÷ all the wrong work it saw.

**Sanity check.** The replayed grade of each run's last accepted submission matches the official
grade in 590 of 593 runs. The 3 mismatches are multi-candidate coding runs, where a different
candidate was finally selected.

**Results.** The Modal rounds (8 rounds, 603 harnessed runs, 993 verdicts, Qwen3-Coder 30B) give:

| Check | Rejection kind | Rejections | Of right work | Precision |
|---|---|---|---|---|
| research `answer.supported` | non-answer | 29 | 0 | 100% |
| research `answer.supported` | quotes did not verify | 62 | 24 | 61% |
| triage `investigation` | duplicate names no real issue | 44 | 30 | **32%** |
| triage `investigation` | a cited file does not exist | 6 | 0 | 100% |
| triage `investigation` | file or impact number (older round, not told apart) | 7 | 4 | 43% |
| coding `solution` | model's tests fail (+ unmapped requirements) | 9 | 6 | **33%** |
| coding `solution` | unmapped requirements (+ suite) | 13 | 6 | 54% |

- **Overall:** 70 of 172 rejections (41%) were of work that was already right.
- **Objective checks:** the two that test something objective (a non-answer, a file that does not
  exist) never rejected right work.
- **Process checks:** the checks on the model's own process (its tests, its requirement mapping,
  its duplicate claim) were wrong about as often as right.

What the rejections did to runs:
- Most false rejections were recovered on the next attempt. Their main cost was extra attempts, and
  so tokens.
- 7 runs ended failed. Under the new policy, 5 of them would have submitted a result instead, and 2
  of those results were right:
  - the Polyglot `affine-cipher` run whose solution passed the hidden tests after four rejections
    (doc 18 §4.3);
  - a SWE-bench run with the right file, rejected for an invalid duplicate claim.
- Correction to doc 18: the journals show 2 research and 3 triage runs that ended failed, not 12
  and 7.

## 2. Policy: hard, soft, inconclusive

A gate failure now says how far it can be trusted (`GateResult` in `ts/src/kernel/harness.ts`):

| Result | Meaning | What the kernel does |
|---|---|---|
| hard (`hard: true`, the gate default) | Objective evidence: no diff, a path that does not exist, tests that passed before the change now failing, code that does not parse, protected tests changed | Retry with feedback. When attempts run out, submit the best attempt with no hard failure; with none, the run fails |
| soft (`hard: false`) | Evidence the model produced or that may itself be wrong: its own tests, a claimed reproduction, an unverified quote, lint that may have failed before | Feedback for up to `softRetries` rounds (default 2), then submit the best attempt as **unverified**. Never fails a run |
| `inconclusive: true` | The check could not run: missing dependency, unknown command, no tests collected, timeout | Journaled with `status: "inconclusive"`. It neither passes nor fails the work: later gates run and support drops to **partial** |

Details:
- **Order of gates.** Gates run in order. A hard failure ends the attempt. Soft failures let the
  later gates run, so the kernel knows whether an attempt has any hard failure.
- **Best attempt.** The fallback submission (`submitBest`) is the attempt with no hard failure and
  the fewest soft ones, the latest on a tie. Phases whose work lives in the work tree (coding's
  solve and implement) use `"latest"`. `false` keeps the old fail-on-exhaustion behaviour.
- **Support.** Every accepted submission gets a label:
  - **verified**: every gate passed;
  - **partial**: no hard failure, but some check was inconclusive, advisory, or accepted by a decider;
  - **unverified**: submitted as the best attempt after retries ran out.

  `s.support()` exposes it to recipes. Coding writes it to `case.solution.support`. `run.finished`
  carries `support` whenever something was less than verified.
- **Deciders.** A decider (doc 19) may accept a soft failure, never a hard one. Accepting a file
  that does not exist or an invalid duplicate is never right.

## 3. Check the check: test validity (coding)

The adaptive coding gate `solution` became four gates:

| Gate | Kind of result | What it checks |
|---|---|---|
| `solution.diff` | hard | The work tree has a non-empty diff outside harness files |
| `solution.suite` | hard only for regressions | The repository's suite against the baseline. Failing tests in files that existed before the run are a `regression` (hard). Failures only in tests the run added belong to `solution.tests`. Lint is soft |
| `solution.tests` | soft | The model's own tests: requirements map to them and the command passes. Failures are classified |
| `solution.validity` | inconclusive only | The tests must fail on the original code (run in a scratch copy of the run's start snapshot), and must reach the changed units |

**Classification** (`classifyFailure` in `ts/src/verify/failures.ts`) reads Python tracebacks,
pytest and unittest summaries, and Node, Jest and Vitest output:

| Class | Example | Treated as |
|---|---|---|
| `assertion` | `AssertionError`, a pytest `E assert` | Evidence about the code (soft: the model wrote the test) |
| `error_in_code` | The innermost frame is outside test files | Evidence about the code (soft) |
| `syntax_error_in_code` | The code does not parse | Hard |
| `broken_test` | An import of a misnamed local module, `NameError` in the test, a missing fixture, a test that does not parse, an ESM import of a name the module does not export | The test's fault (soft). The feedback says to fix the test, not the code |
| `missing_dependency`, `no_tests`, `command_error`, `timeout` | — | Inconclusive |

The same regression rule applies in the pipeline's `implementation` gate and in `finalize`. A full
suite that fails only in the run's own tests no longer fails the run.

**Agreement across candidates.** Candidate selection weights each candidate's test suite by how
many candidates pass it. A suite that every candidate fails counts for nothing, and support breaks
ties.

## 4. The engines in the checks

`ts/src/verify/engine-checks.ts`:
- `resolveLocation`. A location that is not a file is resolved to the one file it means. It tries,
  in order: a path suffix (`export/report.js` → `src/export/report.js`), a dotted module, then a
  symbol through `code.symbol`. Triage rewrites the location and records `resolved` in the evidence.
  When several files match, nothing is guessed. A missing location is dropped from a hypothesis that
  keeps another real one; only a hypothesis left with no real location fails, and that failure is
  hard.
- `unitsAtFrames` maps traceback frames to units with `code.units_at`. The feedback names the
  function the failure is in, and whether that is a test.
- `changedUnits` and `testReach` map `git diff -U0` hunks to units. They then check that some test
  calls, imports or names each changed unit (`code.expand`, two hops in, with a lexical fallback).

Triage also drops an unknown `duplicate_of` when the triage has its own root cause. That was 30 of
the 44 duplicate rejections in the replay. A duplicate claim with no root cause is still hard
(`duplicate_without_root_cause`).

The engine is optional: without it these checks are skipped, and the gates judge as before.

## 5. Escalation and calibration

**Classified escalation.** From the second rejection with the same gate and kind, the feedback
leads with a different action. It comes from the phase's `escalate` hook, or from the kernel's
generic "change approach" text. Then the soft retries end and the best attempt is submitted.

Examples:
- coding `model_tests_fail`: decide whether the test's expectation follows from the task before
  editing either;
- coding `regression`: `code_index expand` on what the failing test calls;
- triage `root_cause`: `code_index locate` instead of guessing paths;
- triage `grounding`: drop numbers that came from no query.

**Calibration from memory.** Memory keeps tallies per harness, gate and kind as `event` items
tagged `check`, with structured `detail`. They come from two sources:
- `harnesskit memory calibrate <replay.json>` imports exact labels from a replay;
- each run with live memory records its own evidence when it finishes. A rejection of a payload
  that was later accepted unchanged with every gate passing counts as false. Phases with
  `submitBest: "latest"` are not labelled, because their payload does not capture the work.

At boot, the session reads the calibration as a journaled memory read. A (gate, kind) with at
least `minSamples` rejections (default 8) and precision below `minPrecision` (default 0.5) becomes
**advisory**: its failures are journaled with `status: "advisory"` and the tallies, but they
neither block nor retry. `checks: false` on a harness turns calibration off. The calibration sums
the 2,000 most recent tallies, so a check's standing follows its recent behaviour.

Calibration is keyed by gate id and kind. A gate whose meaning changes gets a new id or kind, as
coding's `solution` became `solution.*` and triage's `duplicate` became
`duplicate_without_root_cause`. Old labels then stop applying instead of misleading. After changing
a gate, re-run the replay on a new round.

**Repository facts.** `memory.facts` stores facts the harness learns once:
- When no test command is detected and the model's command ran the tests green, coding stores it
  as `test_command`.
- Bootstrap uses it on the next run when detection still finds nothing. The case notes that the
  command came from memory.

## 6. Use

```bash
python3 evals/gates/replay.py --out evals/gates/results/<round>.json --md evals/gates/results/<round>.md
harnesskit memory calibrate evals/gates/results/<round>.json   # import labels
harnesskit memory calibrate                                    # show precision per gate and kind
```

## 7. Not done

- **A new benchmark round under this policy.** The counterfactual above is computed from old
  journals. The real effect on scores and tokens still needs a run.
- **Verdict-level labels for coding from runs.** These need ground truth such as hidden tests or
  CI. The benchmark runner could write graded outcomes into memory after grading.
- **Validity checks for languages other than Python and JavaScript.** Classification falls back to
  `unknown`, which is treated as soft.
