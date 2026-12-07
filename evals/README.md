# HarnessKit evals

Evals for the four TypeScript reference harnesses (Coding Agent, Bug Triage, Deep Research, Multi-Agent), following [design doc 06](../docs/design/06-evals.md). The runner lives in [`ts/src/evals/`](../ts/src/evals/); suites, fixtures and published results live here.

**Status (2026-12-07):** L2 component evals and four L3 suites exist and run. Their graders have been validated with sanity runs. **No live-model run has been made**, so every model entry in [`results/latest.json`](results/latest.json) is `pending` and carries the exact command that would produce it.

## What exists and what is pending

| Layer | What | State |
|---|---|---|
| L1 conformance | Cross-language trajectory equality | Exists separately in [`conformance/`](../conformance/) |
| L2 components | 8 deterministic evals on hand-labelled fixtures (below) | **Built, real measured numbers** |
| L3 `coding-tasks` | 8 fixture repos, hidden tests (`exec`) | Built; sanity-validated; live runs pending |
| L3 `triage-labelled` | 8 issues with labels (`match`) | Built; sanity-validated; live runs pending |
| L3 `research-qa` | 7 questions over a recorded corpus (`research-facts`) | Built; sanity-validated; live runs pending; **LLM judge not built** |
| L3 `orchestration-projects` | 6 multi-task goals, hidden tests on the integration branch (`exec`) | Built; sanity-validated; live runs pending; cost-vs-single-agent baseline not built |
| L4 model matrix | harness × model × strategy at scale, paired bootstrap | Not built |
| `coding-long` suite | | Not built |

Also not built yet: a scheduler with per-provider rate limits (runs are sequential); cost dry-runs (`--max-cost-usd` only stops between runs); a resumable job store; a failure gallery; judge calibration (Cohen's κ); cross-language parity runs. `latest.json` lists these under `not_built`.

## How to run

From the repository root (Node ≥ 22.18, after `cd ts && pnpm install`). `pnpm evals …` inside `ts/` is the same CLI.

```bash
node ts/src/evals/cli.ts list [--json]
node ts/src/evals/cli.ts run <suite> --sanity oracle|null [--split dev|test|all] [--trials N] [--json] [--out <dir>] [--task <id,...>]
node ts/src/evals/cli.ts run <suite> --model anthropic:<model-id> [--trials N] [--split test] [--json] [--out <dir>]
                                     [--cassette <dir> [--cassette-mode record|replay]] [--max-cost-usd <usd>]
node ts/src/evals/cli.ts components [--json] [--only <id,...>] [--out <dir>]
node ts/src/evals/cli.ts report [<results.json>]      # default: evals/results/latest.json
node ts/src/evals/cli.ts export [--fresh] [--json]    # writes evals/results/latest.json
```

- **Exit codes:** `0` means everything ran, even when tasks failed. `2` means a usage error: an unknown suite, command or flag, `--model` with no key, or a non-Anthropic provider. `1` means an internal error.
- `--json` writes the full result object to stdout; progress always goes to stderr.
- Each `run` writes `evals/results/runs/<timestamp>-<suite>-<mode>/results.json`. Next to it, every task trial has its own workspace and durable journals.
- `export` reuses the newest component run and the newest sanity runs, running whichever are missing (`--fresh` re-runs all of them). It adds any local live-model results and marks every other expected model `pending`.
- **Live runs** need `ANTHROPIC_API_KEY`. The model under test plays every role (main, reviewer, worker). `--cassette <dir>` records each trial's model I/O to `<dir>/<suite>/<task>/t<n>.jsonl`, and `--cassette-mode replay` re-runs offline. Before publishing, run on `--split test` with `--trials 5`. The pending entries in `latest.json` give the exact command.

Programmatic API, from `ts/src/evals/index.ts`: `listSuites`, `runSuite`, `runComponentEvals`, `renderReport`, `exportLatest`.

## L2 component evals

Every component eval has two parts. One is a fixture file in [`components/`](components/) that states a written **label policy**, and its labels were written from that policy before the component was run. The other is a scorer that reports precision, recall and accuracy together with the raw confusion counts and a Wilson 95% CI on accuracy. "Positive" means the component flags something: it rejects, denies, or calls a pair a duplicate. Fixtures were not adjusted to raise scores. Where a component misses a case, the miss is listed in `failures` with the reason.

Snapshot (2026-12-07, after the fixes listed below; regenerate with `components`):

| Eval | n | Accuracy | Precision | Recall | Main misses |
|---|---|---|---|---|---|
| `triage.grounding_gate` | 26 | 69.2% | 71.4% | 71.4% | Accepts a real number cited under the wrong field (points, baseline as current, log lines as users). Rejects faithful rounding, % conversion and nested values. |
| `triage.dedup_fingerprint` @0.25 (candidates) | 20 | 65.0% | 64.3% | 81.8% | Misses paraphrases without traces. Unrelated issues that share a generic error get through. |
| `triage.dedup_fingerprint` @0.9 (auto-duplicate) | 20 | 60.0% | 71.4% | 45.5% | **2 false auto-duplicates:** generic errors without frames, or the same frames with a different variable, hash equal. |
| `research.quote_verifier`, quote labels | 25 | 88.0% | 81.3% | 100% | Too strict on case and typography (curly quotes, em dashes). |
| `research.quote_verifier`, claim-support labels | 25 | 64.0% | 75.0% | 70.6% | By design it never reads the claim, so verbatim but irrelevant quotes pass. |
| `coding.code_edit_protection` | 23 | 91.3% | 91.7% | 91.7% | `./a.js` and `a.js` are tracked as different files. A file that changes after a resume is not detected. |
| `multi.validate_dag` | 24 | 75.0% | 100% | 64.7% | Accepts an empty plan, a blank or string `area`, an empty id, and independent tasks that own the same files. |
| `multi.ownership_globs` | 26 | 96.2% | 100% | 93.3% | `[...]` character classes are not supported. |
| `hooks.tamper_bypass_matrix` | 47 | 72.3% | 95.2% | 62.5% | Writes through `shell_run` (sed, rm, git checkout), absolute or case-variant paths, `git commit -nm`, `-m x -n`, `core.hooksPath`, `HUSKY=0`. False positive on `grep -n -m 1`. |
| `durable.crash_resume` | 489 | **100%** recovered | | | Every journal position of a scripted run of each harness (458), and every side effect in coding and triage (31). |

## L3 task suites

Layout follows design doc 06 §2, using JSON instead of YAML so the runner has no extra dependency:

```
evals/suites/<suite>/
├── suite.json            id, version, harness, grader, defaults, expected models, not_built
├── CHANGELOG.md          any task/label/corpus change bumps the version and invalidates comparisons
└── tasks/<task>/
    ├── task.json         id, split (dev|test), tags, harness input
    ├── workspace/        fixture repo (or "workspace": a shared fixture dir)
    └── hidden/           hidden tests, labels or answer keys, and oracle.json; never shown to the harness
```

- **Graders**, in order of preference: execution, then structured match, then judge. `exec` copies the final tree into a fresh directory without `.git` or `.harness`, adds the hidden tests, and runs them. A run passes only if it exits 0 and at least one hidden test ran with none failing. `match` compares fields one by one, ignoring case, with weights, and passes only if every labelled field matches. `research-facts` requires each fact (a substring or a number) to appear in a paragraph that cites a claim whose quote re-verifies verbatim against the corpus. It also requires the citation gate to pass and forbidden assertions to be absent. All graders have unit tests in `ts/test/evals.test.ts`.
- **Split discipline:** tune prompts and policies only on `dev`. Run `test` only for reporting. Tuning against `test` invalidates the suite version.
- **Sanity runs** validate the graders, not models. `--sanity oracle` drives every task with a scripted known-good trajectory from `hidden/oracle.json` and must score 100%. `--sanity null` uses a model that submits the emptiest schema-valid output straight away and must score about 0%. Both appear in results with `"is_sanity": true` and are never reported as model scores. At release the oracle scores 8/8, 8/8, 7/7 and 6/6, and the null model scores 0 on every suite.

## Statistics and provenance

- **Pass rate** is passes divided by (tasks × trials), with a **Wilson 95% CI**. Design doc 06 also asks for a task-level bootstrap; that is not built yet.
- With `--trials N > 1`, **pass@k** uses the unbiased estimator 1 − C(n−c,k)/C(n,k), and **pass^k** (reliability) uses C(c,k)/C(n,k). Both are averaged over tasks for k ∈ {1,2,3,5,10} with k ≤ N. A k larger than the number of trials gives `null`, never a guess.
- **Trajectory metrics** come from the durable journals, never from the harness's own report: steps, tool calls and errors, denials, and failed gates. Token counts come from journaled model usage. Scripted runs report zero tokens, so sanity results carry `tokens: null` and `cost_usd: null`.
- **Cost** uses [`capabilities/anthropic.json`](../capabilities/anthropic.json): model ids and per-MTok prices from the `claude-api` reference, `as_of` 2026-11-03. Prices the source does not state are `null`, and any run that needs one reports its cost as `null` with a note. Totals include cost per run and cost per successful task.
- **Provenance** on every result: git sha and dirty flag, spec version (`spec/VERSION`), suite version, harness and harness version, model, adapter, date, Node version, platform, one seed per trial, and the command that reproduces the result. Model APIs cannot be seeded, so the seeds only label independent trials.
- **Raw trajectories:** every trial result lists its run directory and journal paths. Run directories (`evals/results/runs/`) contain full workspaces and nested git repositories, so they are gitignored. Sanity trajectories are deterministic and come back by re-running the recorded command. Live results must ship their journals and cassettes when they are published.

## Honesty rules

1. Sanity runs are labelled as such and never stand in for a model score.
2. A live-model entry is `pending` until a real run exists. There are no placeholder, estimated or vendor-reported numbers.
3. L2 labels follow written policies and were set before the component ran. Misses are published, not tuned away.
4. Every number carries its provenance and a command that reproduces it.
5. An unknown price stays unknown (`null`).

## Bugs found by these evals

Fixed, each in its own `fix:` commit:

- `code_edit` (ts/src/tools/code.ts): the "Edit already applied" shortcut only ran in the stale-view branch. After a resume (the `durable.crash_resume` after-effect crash points), a re-executed edit told the model "`old` was not found" even though its edit was already in the file. In a live run, the shortcut also reported success without writing when someone else had rewritten the file.
- Hook guards compared raw path strings, so `src/../test/add.test.js` and `test//add.test.js` could edit protected tests, `test/../src/math.js` passed the specify-phase rule, and `.harness/capsules/42/../../../src/report.js` escaped the repro capsule.
- `globMatch`: `src/**/*.js` did not match `src/a.js`, `**/*.test.js` did not match a root-level file, and `?` reached the regex unescaped.
- `verifyEvidence`: an empty or whitespace-only quote counted as verified evidence.
- The eval runner's own `exec` grader counted a test file with no tests as a passing test. A grader unit test caught this.

Open (reported by the evals, not small enough to fix here): text-only and generic-error dedup, grounding-gate field attribution, `validateDag` gaps (empty plan, ownership conflicts, malformed fields that throw), guard gaps through `shell_run`, absolute and case-variant paths, and the bypass regex.

## Adding a task

1. Create `tasks/<id>/task.json` with a unique `id` and `split`, plus `workspace/` and `hidden/`.
2. Write `hidden/oracle.json`, the scripted known-good trajectory (see the `*Oracle` types in `ts/src/evals/drivers.ts`).
3. Run `--sanity oracle` (must be 100%) and `--sanity null` (must be about 0%).
4. Bump the suite version in `suite.json` and add a `CHANGELOG.md` entry.
