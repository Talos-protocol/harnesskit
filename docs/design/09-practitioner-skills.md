# 09 — Techniques Adopted from Practitioner Skills

Status: **Draft** · Sources read on 2026-12-06 · Feeds: 05-harnesses, 08-elite-patterns

Two public collections of agent skills encode hard-won procedures from engineers who use coding agents daily. We read their actual skill files, not summaries, and adopted the techniques below. Each one is mapped to where it lands in HarnessKit and how it changes the design.

| Source | Repos read | Character |
|---|---|---|
| **Matt Pocock** | `mattpocock/skills`: `grilling`, `domain-modeling`, `to-spec`, `to-tickets`, `wayfinder`, `implement`, `implement-spec`, `tdd`, `diagnosing-bugs`, `code-review`, `improve-codebase-architecture`, `codebase-design`, `triage`, `retro` | Alignment, seams and vertical slices, feedback-loop-first debugging, review on separate axes |
| **Lauren Tan (poteto)** | `poteto/noodle` (orchestrator + 29 skills incl. `adversarial-review`, `debugging`, `plan`, `review`, `execute`, `quality`, `testing`, `oops`, `worktree`, `codex`, `refine`, `ruminate`), `poteto/brainmaxxing` (`reflect`, `meditate`), `poteto/how`, `poteto/verification-skill-example` (`verify-atlas`) | Cross-model adversarial review, isolation discipline, proof bars for verification, structural learning |

Both are skill libraries for interactive agents. HarnessKit turns their procedures into **harness stages, gates and tools** that run the same way every time.

---

## 1. Adopted techniques

### A. Alignment before action

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Frontier interview**: ask every question whose prerequisites are settled, in numbered rounds, each with a recommended answer phrased so "yes" accepts it | Pocock `grilling` | New **alignment step** in Coding P0 and Multi-Agent P0 (interactive mode) | Interactive runs resolve decisions before work starts; one round per frontier, not one question at a time |
| "Finding *facts* is your job, never the user's" | Pocock `grilling` | Same step | Facts come from sub-agent exploration; only **decisions** go to the human |
| **Autonomous mode**: never ask, state the recommended action and assumptions | poteto `plan`, `review`, `execute` | Every harness, `mode = interactive \| autonomous` | Autonomous runs write an `assumptions[]` list into the case file; reviewers check them |
| **Domain glossary + ADRs**, created lazily, kept free of implementation detail | Pocock `domain-modeling` | Repo playbook (E12) | The harness reads `GLOSSARY.md` / ADRs before naming things; ADRs only for decisions that are hard to reverse, surprising, and a real trade-off |

### B. Planning in small verifiable slices

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Plan triage**: 1–2 files with an obvious approach → no plan | poteto `plan` Step 0 | Coding P0 | Small tasks skip planning and multi-candidate machinery entirely (E7) |
| **Tracer-bullet vertical slices**, each "demoable or verifiable on its own", with blocking edges | Pocock `to-tickets` | Multi-Agent P0 DAG, Coding long mode `features.json` | Tasks must be vertical slices with their own acceptance check; horizontal "do all the models first" tasks are rejected by the DAG validator |
| **Phase sizing**: one function/type + tests per phase, ≤ 2–3 files, "prefer 8–10 small phases over 3–4 large ones" | poteto `plan` | Plan-execute strategy (04 §3) | Plan validator splits phases above the limits |
| **Expand → migrate in batches → contract** for wide refactors | Pocock `to-tickets` | Coding refactor/migration tasks | Wide mechanical changes are planned in this shape, keeping the build green throughout |
| **Redesign check**: "If we were building this from scratch with this requirement, what would we build?" | poteto `plan` | Coding P2/P3 for features | Planner records the from-scratch design next to the incremental one; reviewer compares |
| **One ticket per session**, claim before work, "plan, don't do" for map-level work | Pocock `wayfinder` | Coding long mode | Worker sessions claim one feature, never resolve two |
| **Seams agreed up front**; "the interface is the test surface" | Pocock `tdd`, `codebase-design` | Coding P3 Specify | Tests are written at public seams; implementation-coupled and tautological tests fail the spec gate |

### C. Debugging discipline

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Feedback loop first**: build "one command" that is red-capable, deterministic, fast and agent-runnable before any hypothesis; "do not proceed to hypothesise without a loop" | Pocock `diagnosing-bugs` | **New pattern E13**; Coding P3 (bugfix), Triage P3a | The repro gate now also checks speed and that a single command runs it |
| **Minimise the repro** until "every remaining element is load-bearing" | Pocock `diagnosing-bugs` | Same | Repro minimisation step before root-cause analysis |
| **3–5 ranked falsifiable hypotheses** ("If X … then Y"), instrument one variable at a time, tag debug logs and clean them up | Pocock `diagnosing-bugs` | **New pattern E14**; Triage P5, Coding P2 (bugfix) | Root-cause output becomes a ranked hypothesis list with predictions; probes are tagged and removed before finalize |
| **Suspect state before code**: diagnose state → environment → config → persistent files → code | poteto `debugging`, `oops` | Triage P5, Coding P1 | Root-cause analysis checks environment and state explanations before code changes |
| **Anti-patterns banned**: bypass flags (`--no-verify`, `SKIP_CHECK=true`), retry loops, shotgun debugging, guards without asking why | poteto `debugging` | Tamper guard (E10) + permissions | Bypass flags are denied by the permission policy; "add a null check" fixes need a root-cause explanation |
| **Grep for the same pattern elsewhere** after a fix | poteto `debugging` | Coding P7 | Finalize runs a pattern search and reports sibling occurrences as follow-ups |
| **Bug-first commits**: commit the failing test separately, then the fix | poteto `testing` | Coding P7 | Bugfix runs produce two commits (`test: reproduce …`, `fix: …`), so reviewers can see red then green |

### D. Review that can't rubber-stamp

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Separate review axes, never merged**: Standards vs. Spec, "to stop one axis from masking the other" | Pocock `code-review` | **E6 upgraded** | Review produces one report per axis, with no blended score |
| **Reviewer lenses**: Architect (fit to stated goal), Skeptic (what breaks it), Minimalist ("what can be deleted without losing the stated goal?") | poteto `adversarial-review` | E6 | Each reviewer takes exactly one lens |
| **Reviewer count scales with diff size**: < 50 lines → Skeptic; 50–200 → + Architect; 200+ → + Minimalist | poteto `adversarial-review` | E6 + E7 | Review cost scales with the change |
| **Cross-model review**: the reviewer runs on a different model from the author | poteto `adversarial-review`, `quality` | E6 (already), now **required** in elite | Config validation fails if `reviewer == main` in elite |
| **State the author's intent first**; reviewers judge against it | poteto `adversarial-review` | Review input contract | Case file carries an explicit `intent` the reviewers receive |
| **Lead judgment**: accept or reject each finding, call out "false positives, overreach, and findings that mistake style for substance" | poteto `adversarial-review`, `how` | New review step | Findings sorted into Act on / Consider / Noted / Dismissed before they reach the author |
| **Options per issue**: numbered issues with 2–3 lettered options, including "do nothing", recommended first | poteto `review` | Review output schema | Objections carry options, which makes author responses cheap and precise |
| **Blocking verdicts include file paths** so the retry can be briefed; nits go to the backlog | poteto `quality` | Gates (E9) | Failed gates produce a retry brief with locations; non-blocking nits never trigger retries |
| **Fowler smell baseline**, overridden by repo standards | Pocock `code-review` | Standards axis | Default smell list ships with the reviewer prompt; repo docs win |

### E. Verification proof bars

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Trust artifacts, not self-reports**: "never trust the worker's self-reported file list", verify with `git diff --stat` | poteto `codex`, `quality` | **New pattern E17**; runtime + Multi-Agent supervisor | Every worker claim (files changed, tests passed) is re-derived by code from the diff and a re-run |
| **"It compiles" is not verification**; drive the user-visible path, check side effects, never call internal handlers as proof | poteto `debugging`, `verify-atlas` | `evaluation/e2e` (04 §8) | E2E verifiers must exercise the user path and assert side effects (DOM, network log, reload round-trip) |
| **Freshness check first**: "a video against a stale bundle is not evidence" | poteto `verify-atlas` | All verifiers | Verifiers confirm the build under test matches the current diff before running |
| **Scope check**: `git diff --stat` against the plan, flag files outside the phase | poteto `quality` | Coding P5/P6, Multi-Agent P3 | Scope violations are a gate failure, not a review comment |
| **Explicit DO-NOT-modify lists** in delegated prompts, because "clean up" is read broadly | poteto `codex` | Delegation contracts (E11) | `TaskSpec` gains a `do_not_modify[]` field enforced by the permission layer |

### F. Isolation and orchestration

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Fresh-context implementer per ticket, in its own worktree, parallel across the frontier; a merger sub-agent merges; review on the integration branch; one fixer for findings** | Pocock `implement-spec` | Multi-Agent P2–P3 | Adopted almost as-is; it matches our DAG + merge-queue design and adds the single-fixer step |
| **Serialized merges** (merge lock), "never edit files on main", never `cd` into a worktree (use `git -C` / exec) | poteto `worktree`, `execute` | Sandbox + tools | Merge queue holds a lock; tools take explicit worktree paths and never rely on cwd |
| **Shared state is never branched** | poteto `worktree` | Blackboard | The blackboard lives outside worktrees |
| **Brief → schedule → dispatch → execute → merge loop**; a scheduler agent reads project state and writes orders; skills carry a prose `schedule:` hint | poteto `noodle` | Multi-Agent P1 | Roles may carry a prose scheduling hint the supervisor reads; state snapshot (`mise`) feeds scheduling |
| **Delegation by coupling**: self-execute coupled changes, sub-agents for 2+ independent changes, cheap models only for mechanical work, "never for architectural decisions" | poteto `execute` | Routing (04 §4), Multi-Agent | Router policy: worker-tier models get only tasks marked `mechanical` |
| **Fan-out explorers with distinct angles + a synthesis agent** | poteto `how` | Research P2, Coding P2 (unfamiliar repos) | Exploration sub-agents get explicitly different angles to avoid redundant reading |

### G. Learning that changes structure

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Mechanical lessons become deterministic checks**; judgement calls stay in prose | Pocock `retro`, poteto `reflect` | **E12 upgraded** | The distiller first asks "can this be a lint rule, script or runtime check?"; only judgement calls become playbook notes |
| **Quality bar for memory**: high-signal, high-frequency or high-impact; "better to present 3 high-signal findings than 9" | poteto `meditate`, `ruminate` | E12 | Playbook additions are capped and pruned periodically |
| **Transcript mining** in batches, skipping already-captured topics, quoting the source | poteto `ruminate` | Offline E12 job | Trajectories feed a periodic lesson-mining job |
| **Environment retro**: navigation, automated checks, tool economy, no-ops, information access | Pocock `retro` | Eval failure taxonomy (06 §7) | Failed trajectories are tagged with these categories |

### H. Triage specifics

| Technique | Source | Where it lands | Change |
|---|---|---|---|
| **Triage as a state machine**: one category role (`bug`, `enhancement`) and one state role (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) per issue | Pocock `triage` | Bug Triage P7 | `next_action` maps to exactly one state label; `ready-for-agent` is the hand-off to the Coding Agent |
| **Check prior rejections** (`.out-of-scope/`) before grilling or classifying | Pocock `triage` | Bug Triage P2 | Dedupe also searches recorded won't-fix decisions |
| **AI disclosure** on every posted comment | Pocock `triage` | Bug Triage P7 actions | Comments start with a disclosure line |

---

## 2. What we deliberately did not adopt

| Technique | Why not (yet) |
|---|---|
| Human approval of every seam before TDD (Pocock `tdd`) | Kept for interactive mode; autonomous mode records seams as assumptions and lets review check them |
| Reviewers must not be sub-agents, only another model's CLI (poteto `adversarial-review`) | HarnessKit is model-agnostic in-process; we keep the intent (different model, fresh context) without requiring a separate CLI |
| Prose style rules for code-adjacent output (poteto `unslop`) | Used only for Deep Research report rendering, as an optional style pass |
| HTML architecture reports (Pocock `improve-codebase-architecture`) | Out of scope for v0 harnesses; a candidate for a future "architecture review" harness |

## 3. Pattern changes in 08

| Pattern | Change |
|---|---|
| E6 Independent review | Upgraded: separate axes, single-lens reviewers, reviewer count by diff size, cross-model required in elite, lead judgment, options per issue |
| E12 Experience memory | Upgraded: mechanical lessons become checks first; memory quality bar; transcript mining |
| **E13 Feedback loop first** | New |
| **E14 Falsifiable hypotheses** | New |
| **E15 Alignment before action** | New |
| **E16 Small verifiable slices** | New |
| **E17 Trust artifacts, not self-reports** | New |
