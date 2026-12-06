# 08 — Elite Patterns

Status: **Draft** · Applies to: every harness in [05-harnesses/](05-harnesses/README.md)

"Elite" here does not mean more agents or more tokens. It means **spending compute where verification can turn it into accuracy, and nowhere else.** The patterns below are what separates a demo agent from a top-of-leaderboard system. Each one comes with its mechanics, its cost, the published evidence behind it, and a **proof obligation**: the ablation it must win in our own evals (06) before a harness turns it on by default.

---

## The governing idea: compute is only useful when it can be verified

```
                 more candidates / deeper search
                              │
                              ▼
   accuracy gain  =  coverage (does any candidate solve it?)  ×  selection (can we pick it?)
```

CodeMonkeys (Ehrlich et al., 2025) makes this explicit for software engineering: generating more candidates raises *coverage*, but the final score depends on *selection*. Their selection recovered roughly half of the gap between random choice and an oracle. Every elite pattern below is either a **coverage** pattern or a **selection** pattern, and coverage patterns are worthless without a selection pattern that can exploit them.

## Harness profiles

Every harness exposes three profiles with the same interfaces. The profile only changes which patterns are enabled and how much compute they get.

| Profile | Intent | Typical cost | Enabled patterns |
|---|---|---|---|
| `fast` | Interactive, latency-sensitive | 1× | E3, E8, E10, E11, E13, E15, E17 |
| `standard` | Default production quality | ~2–4× | + E4, E5, E6, E9, E14, E16 |
| `elite` | Maximum verified quality | ~5–20× | + E1, E2, E7, E12 |

Profiles are named defaults, not magic. Every pattern is individually switchable in config, and the Benchmarks section publishes the cost/quality curve across profiles.

---

## E1 — Parallel candidates with verifier-led selection (coverage + selection)

**Mechanics.** From one environment snapshot, run *k* independent trajectories that each produce a candidate (patch, report, decision) **and the evidence to judge it** (tests, citations). Select in three stages:

1. **Hard filter:** drop candidates that fail objective checks (build, regression tests, schema).
2. **Cross-validation:** run every surviving candidate against the union of all candidates' generated tests and vote. A candidate that passes tests written by *other* trajectories is stronger evidence than one that passes its own.
3. **Comparative selection:** a selector agent compares the top 2–3 finalists side by side (diffs + evidence) and may run extra checks before choosing. Tie-break: smallest correct change.

**Diversity.** Temperature alone gives correlated candidates (a limitation CodeMonkeys reports). Diversify across localization hypotheses, strategies (react vs. plan-execute), prompts and, where available, models.

**Evidence.** Agentless sampled ~40 candidate patches per issue and selected using regression tests, reproduction tests and majority voting over normalized patches. CodeMonkeys generated 10 (edit, test) pairs per issue and selected by test voting plus a selection agent over the top 3.

**Cost.** ~k× generation, plus selection. **Proof obligation:** on the harness's `test` split, elite@k must beat standard by a statistically significant margin at the reported cost; publish the coverage-vs-k and selection-accuracy curves.

## E2 — Snapshot, fork and backtrack (coverage)

**Mechanics.** The sandbox supports `snapshot()` / `fork(snapshot)` / `restore(snapshot)` (container checkpoint, filesystem overlay or git worktree + process restart). At decision points (after localization, after a failed verification), the harness can fork alternatives instead of digging deeper into a failing path, and abandon branches whose value estimate drops.

**When.** Long tasks where early mistakes are expensive. CodeMonkeys notes the tension: one deep trajectory avoids the selection problem, while many shallow ones need selection. Forking at *specific* decision points is the middle ground.

**Proof obligation:** fewer "slow failures" (runs that burn their budget on a wrong path) and higher completion at equal cost compared with E1 alone. SWE-agent's analysis notes agents "succeed quickly and fail slowly".

## E3 — Agent-computer interface (ACI) engineering

**Mechanics.** Tools designed for the model, not for humans:

- windowed file viewing (e.g. 100-line windows with `goto` / scroll) instead of dumping files;
- search with capped, summarized results;
- structured edits (search/replace with uniqueness checks) with **lint/type-check on every edit**, auto-reverting invalid edits and showing the error;
- concise, actionable feedback, and explicit "no output" messages instead of silence.

**Evidence.** SWE-agent's ablations: removing its edit tool cut its SWE-bench Lite score from 18.0% to 10.3%. Anthropic reports a tool-description rewrite by a tool-testing agent cut task time by 40%.

**Proof obligation:** per-tool ablations in L2/L3; tool error rate and invalid-argument rate tracked per release.

## E4 — Coarse-to-fine localization (selection of context)

**Mechanics.** Narrow context in stages: **repository map → candidate files → symbols (classes/functions) → exact edit or evidence locations.** Combine lexical search, symbol graph (tree-sitter + LSP), embeddings and signals from the task (stack traces, error strings, file mentions). The model ranks at each stage; code does the retrieval. Output is a `LocalizationReport` with ranked locations and confidence.

**Evidence.** Agentless's hierarchical localization (files → classes/functions → edit locations). CodeMonkeys's file-ranking context stage reports 92.6% recall, and identifies missed files (7.4%) as a hard ceiling. **Localization recall is a ceiling on everything after it**, so it is measured on its own.

**Proof obligation:** file-level recall@k against gold edit locations in `coding-tasks`; must not drop when compaction or segment resets happen.

## E5 — Executable specifications first (selection)

**Mechanics.** Before changing anything, turn the task into a check that fails now:

- bugs → a **reproduction** test/script that fails on the unmodified code;
- features → **acceptance** tests derived from the spec;
- research claims → required facts or evidence spans.

Validate the check itself: it must fail before the change, be deterministic (run 3×), and test the behaviour, not the implementation.

**Evidence.** Agentless kept LLM-written reproduction tests only if they reproduced the issue on the unpatched repository, then used them for selection. It also reports that many generated reproduction tests were wrong (only 94 of 213 passed on the ground-truth patch), which is why validation is part of the pattern. CodeMonkeys required each test to fail before the edit and pass after.

**Proof obligation:** reproduction validity rate (fails-before / passes-on-gold) in L2; selection accuracy gain in L3.

## E6 — Independent review (selection)

**Mechanics.** A reviewer sub-agent with a **fresh context** sees only the task, the final artefact (diff/report/decision) and the evidence, never the author's reasoning. It checks scope creep, test tampering, security issues, unsupported claims and convention violations. It must cite evidence for every objection; the author gets bounded rounds to respond. Use a different model or strategy from the author where possible, to avoid shared blind spots.

**Lens separation** (from Pocock's `code-review` and poteto's `adversarial-review`, see 09 §D):

- Reports stay on **separate axes** (Standards vs. Spec) and are never merged into one score, so one axis can't mask the other.
- Each reviewer takes **one lens**: Architect (does the design serve the stated goal?), Skeptic (what breaks it?), Minimalist (what can be deleted without losing the goal?).
- **Reviewer count scales with diff size**: under 50 lines, Skeptic only; 50–200 lines, add Architect; over 200, add Minimalist.
- Reviewers receive the author's **stated intent** and judge against it.
- A **lead judgment** pass sorts findings into Act on / Consider / Noted / Dismissed, rejecting false positives, overreach and style-as-substance.
- Each issue carries 2–3 options, including "do nothing", recommended first.
- In elite, the reviewer model **must** differ from the author model.

**Proof obligation:** defects caught per review on seeded-defect tasks (L2), and false-objection rate.

## E7 — Adaptive compute (effort scaling)

**Mechanics.** A cheap first pass estimates difficulty and task type, then sets profile knobs: reasoning effort, k for E1, number of sub-agents, verification depth. Rules are written into prompts *and* enforced by code budgets.

**Evidence.** Anthropic's research system embeds scaling rules in prompts: simple fact-finding uses 1 agent with 3–10 tool calls; comparisons use 2–4 sub-agents; complex research uses more than 10. Without the rules, early versions spawned 50 sub-agents for simple queries. In their BrowseComp analysis, token usage explained 80% of performance variance, so the dial matters.

**Proof obligation:** cost per successful task falls versus a fixed-elite policy, with completion within the CI of fixed-elite.

## E8 — Externalized structured state

**Mechanics.** Anything that must survive a context reset lives outside the conversation, in structured files the harness (not the model) controls: plans, feature lists with pass flags, claim graphs, progress logs, decision records. Models update state through narrow tools (`feature_set_status`, `claim_add_evidence`), never by rewriting the file. JSON over Markdown for anything the model must not casually rewrite.

**Evidence.** Anthropic's long-running harness work (feature list JSON where only `passes` may change; progress files; git), and the research system's lead agent saving its plan to memory before the context fills.

**Proof obligation:** completion on `coding-long` and long research tasks across forced segment resets equals completion without resets (within CI).

## E9 — Ground-truth gates everywhere

**Mechanics.** No phase transition happens on the model's word. Each transition has a gate: tests pass, schema validates, citation supports the claim, reproduction fails before and passes after. Gates produce concise evidence that goes back to the model on failure.

**Proof obligation:** rate of "claimed success, actually failed" in L3 trajectories trends to zero.

## E10 — Online guards

**Mechanics.** Cheap, deterministic monitors inside the loop:

| Guard | Detects | Response |
|---|---|---|
| Loop detector | Same tool + same args ≥ 3× | Inject a "you are repeating" notice; then force replan |
| Stall detector | No state progress over N steps | Replan, or fork (E2) |
| Burn-rate monitor | Budget burning faster than progress | Lower effort, narrow scope, or finalize gracefully |
| Tamper detector | Edits to tests, configs or CI to make checks pass | Deny + report to reviewer |
| Flake detector | Verification result changes on re-run | Re-run 3×; mark flaky; exclude from gates |

**Proof obligation:** guard precision on labelled trajectory sets (false alarms cost steps).

## E11 — Delegation contracts

**Mechanics.** Sub-agents receive a structured brief: objective, output format, tools and sources to use, explicit boundaries (what *not* to do), budget and deliverable schema. They return condensed results (≤ 2k tokens by default) plus handles to artefacts, never raw dumps.

**Evidence.** Anthropic found vague sub-agent instructions led to duplicated work. Each sub-agent needs "an objective, an output format, guidance on the tools and sources to use, and clear task boundaries."

**Proof obligation:** duplicated-work rate and parent context size in multi-agent L3 runs.

## E12 — Experience memory (learning without fine-tuning)

**Mechanics.** After each run, a distiller extracts **reusable, verified lessons** into a per-repository or per-domain playbook: build commands, flaky tests, conventions, past failure causes, good search sources. Lessons are retrieved at the start of later runs.

**Structure before notes** (Pocock `retro`, poteto `reflect`): the distiller first asks whether a lesson can become a lint rule, script, config flag or runtime check. Mechanical lessons become **deterministic checks**; only judgement calls become playbook notes. A quality bar applies: a lesson must be high-signal, high-frequency or high-impact, and fewer, stronger lessons beat many weak ones.

Safeguards:

- only lessons from **verified-successful** runs, or verified failure analyses;
- each lesson carries provenance (run ID) and an expiry;
- the playbook is a reviewed file in the repo (source-owned), not hidden state;
- an eval gate checks that adding the playbook doesn't regress the `test` split, which guards against memory poisoning.

**Proof obligation:** improvement on repeated-repository tasks over cold starts, with no regression on unseen repositories.

## E13 — Feedback loop first (selection)

**Mechanics.** Before forming any hypothesis about a bug, build **one command** that is red-capable, deterministic, fast and runnable by the agent. Prefer the tightest loop available, in this rough order: failing unit test → failing integration test → script → recorded replay → human-in-the-loop script. Then **minimise** the reproduction until every remaining element is load-bearing.

**Source.** Pocock's `diagnosing-bugs`: "Do not proceed to hypothesise without a loop." poteto's `testing`: reproduce, write a failing test, commit it separately, then fix.

**Proof obligation:** time-to-first-red and fix success rate vs. hypothesis-first debugging on `coding-tasks` bugfixes.

## E14 — Falsifiable hypotheses (selection)

**Mechanics.** Root-cause analysis produces **3–5 ranked hypotheses**, each with a prediction ("If X is the cause, then Y will happen when Z"). Test them by instrumenting **one variable at a time**, with tagged debug probes that are removed before finalize. Check state, environment and config explanations before code (poteto `oops`: state → environment → config → persistent files → code).

**Source.** Pocock `diagnosing-bugs`; poteto `debugging` ("Ask 'why?' until you hit the actual cause") and `oops`.

**Proof obligation:** root-cause accuracy on `triage-labelled` and `coding-tasks` bugs vs. a single-hypothesis baseline.

## E15 — Alignment before action

**Mechanics.** Two modes:

- **Interactive:** a frontier interview. Every question whose prerequisites are settled is asked in one numbered round, each with a recommended answer phrased so "yes" accepts it. Facts are found by the agent (via exploration sub-agents); only decisions go to the human. Work starts when the frontier is empty.
- **Autonomous:** never ask. Record `assumptions[]` and the recommended choice in the case file, where reviewers check them.

**Source.** Pocock `grilling` ("Finding *facts* is your job, never the user's"); poteto's autonomous modes in `plan`, `review` and `execute`.

**Proof obligation:** fewer "solved the wrong problem" failures in L3 (scored by the Spec review axis) at an acceptable number of questions per task.

## E16 — Small verifiable slices

**Mechanics.** Decompose work into **tracer-bullet vertical slices**, each demoable or verifiable on its own, with explicit blocking edges. Size phases small (one function or type plus tests, ≤ 2–3 files; prefer 8–10 small phases to 3–4 large ones). Use **expand → migrate in batches → contract** for wide refactors. Skip planning entirely for 1–2-file changes with an obvious approach.

**Source.** Pocock `to-tickets`, `wayfinder`; poteto `plan`.

**Proof obligation:** completion and merge-conflict rate in `orchestration-projects` and `coding-long` vs. coarse horizontal decomposition.

## E17 — Trust artifacts, not self-reports

**Mechanics.** Never accept a worker's own account of what it did. Code re-derives every claim: files changed from `git diff --stat`, tests passed from a re-run, scope from the diff vs. the plan, freshness from the build under test matching the current diff. Delegated prompts carry explicit `do_not_modify[]` lists, enforced by the permission layer.

**Source.** poteto `codex` ("never trust the worker's self-reported file list"), `quality`, `verify-atlas` ("a video against a stale bundle is not evidence").

**Proof obligation:** rate of accepted-but-false worker claims in multi-agent trajectories trends to zero.

---

## Pattern-to-harness map

| Pattern | Coding | Triage | Research | Multi-agent |
|---|---|---|---|---|
| E1 Parallel candidates + selection | ● patches | ○ classification votes | ● section drafts | ○ alternative plans |
| E2 Snapshot / fork | ● | ● repro/bisect | — | ● per-agent worktrees |
| E3 ACI engineering | ● | ● | ● search tools | ● |
| E4 Coarse-to-fine localization | ● | ● root cause (code + failing spans) | ● sources → passages | ○ |
| E5 Executable specs first | ● repro/acceptance | ● repro | ● required facts | ● acceptance criteria |
| E6 Independent review | ● | ○ | ● red-team | ● |
| E7 Adaptive compute | ● | ● | ● | ● |
| E8 External state | ● features.json | ● case file | ● claim graph | ● task DAG |
| E9 Ground-truth gates | ● | ● | ● | ● |
| E10 Online guards | ● | ● | ● | ● |
| E11 Delegation contracts | ○ | ○ | ● | ● |
| E12 Experience memory | ● | ● | ○ | ○ |
| E13 Feedback loop first | ● bugfixes | ● repro | — | ○ |
| E14 Falsifiable hypotheses | ● bugfixes | ● root cause | — | — |
| E15 Alignment before action | ● | ○ | ● scope | ● |
| E16 Small verifiable slices | ● long mode | — | ○ | ● DAG |
| E17 Trust artifacts, not self-reports | ● | ● | ● citations | ● |

● core to the harness's elite profile · ○ optional

## References

- Ehrlich et al., *CodeMonkeys: Scaling Test-Time Compute for Software Engineering* (arXiv:2501.14723, 2025).
- Xia et al., *Agentless: Demystifying LLM-based Software Engineering Agents* (arXiv:2407.01489, 2024).
- Yang et al., *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering* (arXiv:2405.15793, 2024).
- Anthropic, *How we built our multi-agent research system* (Jun 2025).
- Matt Pocock, `mattpocock/skills`; Lauren Tan (poteto), `poteto/noodle`, `poteto/brainmaxxing`, `poteto/how`, `poteto/verification-skill-example`. See [09](09-practitioner-skills.md).
- Anthropic, *Effective harnesses for long-running agents* (Nov 2025); *Effective context engineering for AI agents* (Sep 2025); *Writing effective tools for agents* (Sep 2025); *Building effective agents* (Dec 2024).

Published figures above are as reported by their authors on their benchmarks and models. They motivate the patterns; our own evals decide the defaults.
