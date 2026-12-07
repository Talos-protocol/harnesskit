# H.01 — Coding Agent

Status: **Draft** · Registry: `coding-harness` (a kernel recipe: `ts/src/recipes/coding/`, design doc [15](../15-harness-kernel.md)) · Suites: `coding-tasks`, `coding-long`

## 1. Mission and definition of done

Make a **verified, minimal, reviewable** change to a real repository that satisfies a task (bug fix, feature, refactor), or run a multi-session project to completion.

A run succeeds only when **all** hold:

1. the task's executable specification (reproduction or acceptance tests) passes;
2. impacted regression tests pass, and the full suite passes at the end of the run;
3. static checks (type-check, lint, build) pass;
4. the independent review has no unresolved blocking objections (standard and elite);
5. no protected files were tampered with (tests, CI, lockfiles), except through approved, explicitly scoped changes.

## 2. Architecture

```
 task
  │
  ▼
 P0 [code+model] INTAKE ─────── classify task type, estimate difficulty → choose profile knobs (E7)
  │
  ▼
 P1 [code] BOOTSTRAP ─────────── detect build/test/lint commands · install deps (cached) · baseline run
  │                              · repo map (tree-sitter symbols + reference graph) · start LSP
  │                              · SNAPSHOT S0 (E2)                               gate: baseline recorded
  ▼
 P2 (model) LOCALIZE ─────────── coarse→fine: repo map → files → symbols → edit locations (E4)
  │                              read-only tools                         gate: LocalizationReport valid
  ▼
 P3 (model) SPECIFY ──────────── write repro / acceptance tests (E5)
  │                              gate: fails on S0 · deterministic ×3 · tests behaviour not internals
  ▼
 P4 (model) IMPLEMENT ───────────────────────────────────────────────── × k candidates in elite (E1)
  │   from S0 fork, each with a different localization hypothesis / strategy / model
  │   plan → edit (lint+typecheck on every edit, E3) → run spec tests → iterate
  │   gate per candidate: spec tests pass · impacted regression tests pass · static checks pass
  ▼
 P5 [code+model] SELECT ──────── hard filter → cross-validate on union of tests → comparative selector (E1)
  │                              gate: exactly one candidate selected with evidence
  ▼
 P6 (model) REVIEW ───────────── fresh-context reviewer: diff + task + evidence only (E6)
  │                              blocking objection → back to P4 (bounded rounds) on the selected branch
  ▼
 P7 [code] FINALIZE ──────────── full test suite · commit(s) · PR description from evidence · playbook update (E12)
```

Online guards (E10) run in every model phase: loop, stall, burn-rate, tamper and flake detection.

## 3. Phases in detail

### P0 Intake (code + model)
- Classifies the task (`bugfix | feature | refactor | migration | test | docs`) and extracts explicit requirements, mentioned files, stack traces and error strings.
- Estimates difficulty from cheap signals (issue length, number of components mentioned, stack trace depth, repo size) plus a fast-model judgement.
- Outputs `IntakeReport` and the **compute plan**: effort level, k, review rounds, whether long-running mode is needed (task spans more than ~1 day of human work or many features → long mode, §6).
- **Plan triage (E16):** a 1–2-file change with an obvious approach skips planning and multi-candidate machinery regardless of profile.
- **Alignment (E15):** in interactive mode, one frontier interview round. Facts come from exploration; only decisions go to the human, each with a recommended answer. In autonomous mode, `assumptions[]` and the author's `intent` are written to the case file for reviewers to check.

### P1 Bootstrap (code)
- Command discovery: package manifests, Makefile/justfile, CI config, README. Unknowns are resolved by one short model call that may only *read*.
- Baseline: run the test suite once (or a time-boxed sample) to record **pre-existing failures** and flaky tests, so they are never blamed on the change.
- Code intelligence:
  - **repo map:** files → top-level symbols with signatures, ranked by reference-graph centrality, rendered within a token budget;
  - **LSP:** go-to-definition, references, diagnostics, hover types.
- Snapshot `S0` of the sandbox.

### P2 Localize (model, read-only)
Coarse-to-fine (E4):

| Stage | Retrieval (code) | Decision (model) |
|---|---|---|
| Files | Lexical search on error strings and identifiers, stack-trace frames, embeddings over file summaries, repo-map centrality | Rank top-N files with reasons |
| Symbols | Skeletons (signatures + docstrings) of ranked files; LSP references | Select classes/functions |
| Locations | Windowed views of selected symbols | Exact edit locations + hypotheses |

Output:

```text
LocalizationReport {
  hypotheses: [{ id, summary, locations: [{ path, symbol, lines }], confidence }],
  related_tests: path[],     # from import graph + naming conventions
  open_questions: string[]
}
```

Multiple hypotheses are kept on purpose: they seed candidate diversity in P4.

For **bugfixes**, P2 runs after the feedback loop exists (P3 builds it first for bugs) and hypotheses follow E14: 3–5 ranked, each with a falsifiable prediction, tested one variable at a time with tagged probes. State, environment and config explanations are checked before code. In unfamiliar repositories, exploration fans out to sub-agents with **distinct angles** (entry points, data flow, tests, recent history) and a synthesis step (poteto `how`).

### P3 Specify (model)
- **Bugfix:** reproduction test in the project's own test framework (preferred) or a standalone script.
- **Feature:** acceptance tests derived from the requirements; for UI, an end-to-end scenario.
- **Refactor:** characterization tests that pin current behaviour (these must **pass** on S0).

- **Bugfix ordering (E13):** build the feedback loop *before* localization: one command that is red-capable, deterministic, fast and agent-runnable, then **minimise** the repro until every element is load-bearing.
- **Seams:** tests target public interfaces ("the interface is the test surface"). Implementation-coupled tests and **tautological** tests (expected values not taken from an independent source of truth) fail the gate.

Gate (E5, E13): fails on S0 for bugfix/feature (passes for refactor) · deterministic across 3 runs · single command · fast enough to run on every edit · asserts on behaviour visible to users or callers. Tests that fail the gate are rewritten (bounded); if specification is impossible, the run continues with `spec: weak`, which is recorded and lowers selection confidence.

### P4 Implement (model, k candidates)
Each candidate runs in its own fork of `S0` (git worktree + sandbox overlay):

- **Diversity sources** (elite): different localization hypothesis · `react` vs `plan-execute` · different prompt variant · different configured model. Temperature is not relied on for diversity.
- **ACI** (E3): `code_view(path, line, window=100)`, `code_search(query, scope)` with capped results, `code_edit(path, old, new)` requiring a unique match, `code_create`, `shell_run`, `lsp_definition`, `lsp_references`, `test_run(selector)`. Every edit runs a fast lint + type-check on the touched file; edits that introduce syntax errors are auto-reverted, and the error is shown.
- **Test selection:** after each edit, run the spec tests plus impacted tests (import graph / coverage map from P1), not the whole suite.
- **Tamper guard:** edits to existing tests, CI config, lockfiles or snapshot files are denied unless the task is explicitly about them; new test files are allowed.

Gate per candidate: protected files unchanged since the spec snapshot · spec tests pass · impacted regression tests pass (excluding baseline failures and known-flaky) · static checks pass.

#### Tamper protection in two layers (reference implementation)

1. **Hook guards** (`guardImplementation`, `onlyTestFiles` in `ts/src/recipes/coding/index.ts`, re-exported from `ts/src/harnesses/coding/index.ts`) inspect each tool call before it runs. Paths are normalized and resolved against every spelling of the sandbox root (host path, realpath, the container mount), and compared case-insensitively. `shell_run` commands go through a best-effort shell analyzer (`analyzeShell` in `ts/src/tools/shell.ts`) that finds writes made through redirection, `sed -i`/`perl -i`, `tee`, `cp`/`mv`/`ln`/`install`, `rm`/`truncate`/`touch`/`dd`, `git checkout|restore|rm|mv|clean|stash|reset --hard`, `find -delete|-exec`, `tar -x`, `unzip`, and the same inside `sh -c`, `eval`, `$(…)`, `env`, `sudo` and `xargs`. It follows `cd`, `git -C` and simple variable assignments, and skips heredoc bodies. Hook bypasses are parsed, not regex-matched: `--no-verify` in any position, `git commit -n` in any cluster (`-nm`, `-m x -n`), `git -c core.hooksPath=…`, `git config core.hooksPath`, hook-skip variables (`HUSKY=0`, `SKIP=…`, `SKIP_*`, `GIT_CONFIG_*`), writes into `.git/`, push, `reset --hard`, `--amend` and rebase.
2. **Git-diff backstop** (`checkProtectedUnchanged` in `ts/src/harnesses/common.ts`). Before P4, the harness pins the work tree as the spec left it (`snapshotWorkspace` → `refs/harnesskit/<run>/spec`, built with a private index, so the user's index, HEAD and branches are untouched). Every implementation gate diffs the protected files against that snapshot. Any change, by any tool, fails the gate: the files are restored (`restoreProtected`) and the model is told which ones it changed.

The parser is **not complete** and is not the guarantee. Interpreters (`node -e`, `python -c`), scripts, `patch`/`git apply`, `xargs` with stdin targets and fully dynamic targets (`> "$OUT"`) are reported as `unresolved` rather than guessed. The backstop is what holds, including in a host-driven mode where an external agent edits files with its own tools and no hook ever sees the write.

### Git hooks on the harness's commits

`runCodingAgent({ gitHooks })` controls the repository's own hooks on the commits the harness makes:

| Value | Behaviour |
|---|---|
| `"run"` (default) | Commits run the user's hooks (`pre-commit`, `commit-msg`, …), honoring `core.hooksPath`. A failing hook is a gate: its output goes back to the model through a new P4 round ("fix what they report; do not bypass or disable the hooks"), bounded by `maxVerifyAttempts`, then the commit is retried. A commit that fails with no hooks installed fails the run. |
| `"skip"` | Commits use `git -c core.hooksPath=/dev/null`. Use only when hooks cannot run in the sandbox. |

The choice is recorded as `git_hooks` in `run.started`, so trajectories show whether the commits went through the repository's checks. The model itself can never skip hooks: the bypass guard denies it in every phase.

### P5 Select (code + model)
1. **Hard filter:** drop candidates failing the P4 gate.
2. **Cross-validation:** run each surviving candidate against all candidates' spec tests; score = tests passed, weighted by how many candidates' tests agree.
3. **Comparative selection:** a selector compares the top 2–3 side by side: diffs, test evidence, localization hypothesis. It may write and run one discriminating test. It returns a choice with a rationale.
4. **Tie-break:** smaller diff; fewer files touched; no new dependencies.

Fast and standard profiles run k = 1, so P5 reduces to the hard filter.

### P6 Review (model, fresh context)
Lens-separated, cross-model review (E6 as upgraded in 09 §D):

- **Two axes, two reports, never merged:** *Spec* (does the diff do what the task and stated `intent` asked?) and *Standards* (repo docs, then a default code-smell baseline).
- **Single-lens reviewers, count by diff size:** Skeptic (< 50 lines) · + Architect (50–200) · + Minimalist (> 200), each with a fresh context: task, intent, assumptions, diff, test evidence, repo map. Never the author's reasoning.
- **Code-checked scope (E17):** `git diff --stat` against the plan; files outside it are a gate failure, not a comment.
- **Lead judgment:** findings are sorted into Act on / Consider / Noted / Dismissed; false positives and style-as-substance are dismissed with a reason.
- Each kept issue has 2–3 options, including "do nothing", recommended first. Blocking issues return to P4 with file paths (max `review_rounds`); non-blocking nits go to the backlog and never trigger a retry.

### P7 Finalize (code)
- Full test suite; any new failure compared with the baseline returns to P4 (once) or fails the run.
- Removes tagged debug probes (E14) and fails if any remain.
- **Bug-first commits:** for bugfixes, the failing test is committed separately (`test: reproduce …`), then the fix (`fix: …`), so reviewers see red, then green. Other changes use one commit per logical change, foundations first, and only files this run changed.
- Searches for the **same pattern elsewhere** and lists sibling occurrences as follow-ups.
- The PR description is generated from the case file (problem, intent, assumptions, localization, approach, tests, review notes, risks).
- The playbook distiller (E12) proposes lessons from this run as a diff to `harness/coding/playbook.md`.

## 4. Case file

```text
CodingCase {
  task, intake: IntakeReport, compute_plan,
  baseline: { commands, failing_tests, flaky_tests, duration_s },
  localization: LocalizationReport,
  spec: { tests: path[], strength: "strong" | "weak", validated: bool },
  candidates: [{ id, fork, hypothesis_id, strategy, model, diff_ref, gate: Verdict, xval_score }],
  selected?: { candidate_id, rationale },
  review: [{ round, objections[], resolved: bool }],
  result: { outcome, commits[], pr_body_ref }
}
```

## 5. Profiles

| Knob | fast | standard | elite |
|---|---|---|---|
| Localization | single pass, files + locations | full coarse-to-fine | full + 2–3 hypotheses |
| Executable spec | optional | required (weak allowed) | required + validation |
| Candidates (k) | 1 | 1 | 3–8 (adaptive, E7) |
| Selection | gate only | gate only | cross-validation + selector |
| Review | — | 1 round | 2 rounds, different model |
| Fork on failure (E2) | — | — | yes, at P4 failure |
| Main effort | medium | high | high/xhigh where measured to help |

## 6. Long-running mode

For projects, not single tasks, P0 triggers long mode:

- **Initializer session:** writes `features.json` (each end-to-end feature with `passes: false`), `init.sh`, `progress.md`, and the first commit.
- Features are **vertical slices** (E16), each verifiable on its own, with blocking edges.
- **Worker sessions** claim exactly one feature before starting and never resolve two. They orient (read progress, git log, `features.json`; run `init.sh` and a smoke test) → claim the highest-priority unblocked failing feature → run P2–P7 for that feature → set `passes: true` only through `feature_set_status`, which requires gate evidence → commit → append progress.
- Each feature is a new context segment, seeded from the case file.

## 7. Failure modes

| Failure | Detection | Mitigation |
|---|---|---|
| Wrong localization | Spec tests can't be made to pass; reviewer flags | Multiple hypotheses (P2); fork (E2) |
| Invalid reproduction test | Fails P3 gate, or passes on S0 | Rewrite bounded; `spec: weak` lowers confidence |
| Overfitting to its own test | Candidate fails others' tests in cross-validation | E1 cross-validation; reviewer checks the test |
| Test or CI tampering | Tamper guard (tool calls, parsed shell); git-diff backstop at every gate | Deny; restore protected files and fail the gate; reviewer blocking objection |
| Repository hooks reject the commit | `git commit` exit code with hooks installed (`gitHooks: "run"`) | Hook output returned to P4 as gate feedback |
| Secrets in tool or gate output | Deterministic redactor (env values with secret-looking names, key formats) | Replaced with `[REDACTED:<kind>]` before the model, journal and case file see it |
| Scope creep / large diffs | Diff size vs. plan; reviewer | Tie-break on minimality; blocking objection |
| Slow failure (budget burn on a dead end) | Burn-rate and stall guards | Replan or fork; graceful finish with notes |
| Flaky tests | Baseline + flake guard | Excluded from gates, reported |
| Premature victory (long mode) | `features.json` gates | Only gated status changes |

## 8. Eval plan

| Metric | Suite | Measures |
|---|---|---|
| Resolve rate (pass@1, pass^3) | `coding-tasks` | Overall quality per profile |
| Cost and latency per resolved task | `coding-tasks` | Efficiency per profile |
| Localization recall@5 (files), @10 (symbols) | `coding-tasks` (gold patches) | P2 ceiling |
| Spec validity (fails-before, passes-on-gold) | `coding-tasks` | P3 quality |
| Coverage@k vs. selection accuracy | `coding-tasks`, elite | Whether P5 exploits P4 |
| Review catch rate / false objections | seeded-defect set | P6 quality |
| Feature pass rate across resets | `coding-long` | Long mode + E8 |

**Required ablations before defaults are set:** −repo map · −LSP · −spec phase · −cross-validation (selector only) · −review · k ∈ {1, 3, 5, 8} · temperature-only diversity vs. hypothesis/strategy diversity.
