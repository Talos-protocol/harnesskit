# H.04 — Multi-Agent Orchestration

Status: **Draft** · Registry: `harnesses/multi-agent` · Suite: `orchestration-projects`

## 1. Mission and definition of done

Coordinate specialist agents on a goal too large or too parallel for one context, such as implementing several features with review and testing, **and do it measurably better than a single agent at a cost the team accepts.**

Multi-agent systems cost much more: Anthropic reports multi-agent research runs using about 15× the tokens of chat. So this harness carries an explicit **orchestration tax** obligation: on `orchestration-projects`, it must beat the single-agent Coding Agent (H.01, elite) on completion or wall-clock at a reported cost ratio. If it doesn't, the default recommendation is H.01.

A run succeeds when the goal's **global acceptance criteria** pass on the integrated result (not on any one agent's branch), every task in the DAG is done or explicitly dropped with a reason, and the integrated branch is green.

## 2. Architecture

A **hierarchical supervisor over a typed task DAG**, with isolated workspaces and a merge queue. Agents coordinate through **artifacts and the blackboard**, not free-form chat.

```
 goal + acceptance criteria
  │
  ▼
 P0 (model) DECOMPOSE ───────── task DAG: tasks, dependencies, acceptance criteria per task,
  │                              role, estimated size, file/area ownership hints
  │ [code] validate DAG: acyclic · every task has criteria · ownership conflicts flagged
  ▼
 P1 [code] SCHEDULE ──────────── ready tasks (deps done) × available slots × budget
  │                              area leases prevent two writers on the same files
  ▼
 P2 ─── AGENTS (parallel) ─────────────────────────────────────────────────────────────┐
  │   each task → one agent from the role registry, in its own git worktree + sandbox   │
  │   ┌─────────┐ ┌──────────┐ ┌────────────┐ ┌────────┐                              │
  │   │  coder  │ │ reviewer │ │ researcher │ │ tester │  … roles are registry items   │
  │   └────┬────┘ └────┬─────┘ └─────┬──────┘ └───┬────┘                              │
  │        └── TaskResult: outcome · summary · artifacts (branch, report) · evidence ──┘
  ▼
 P3 [code+model] INTEGRATE ───── merge queue: rebase → gates (task criteria + global tests)
  │                              conflict → integrator agent resolves → re-gate
  ▼
 P4 (model) SUPERVISE ────────── read DAG state + results; re-plan: split, retry, re-assign,
  │                              add tasks (bounded), drop with reason → back to P1
  ▼
 P5 [code+model] ACCEPT ──────── global acceptance criteria on the integrated branch
                                 + final independent review (E6) → done
```

## 3. Components in detail

### Role registry
A role is a registry item, not a prompt string:

```text
Role {
  id: "coder" | "reviewer" | "tester" | "researcher" | "integrator" | <custom>,
  harness: "coding" | "deep-research" | "custom",   # roles reuse other harnesses as engines
  profile: "fast" | "standard" | "elite",
  model_role: "main" | "worker" | "reviewer",       # resolved through routing (04 §4)
  tools, permissions,                               # e.g. reviewer: read-only + comment
  budget_share
}
```

Reusing H.01 and H.03 as role engines means multi-agent inherits their phases, gates and evals instead of re-implementing them.

**Delegation by coupling** (poteto `execute`): tightly coupled changes stay in one task with one agent; independent changes become parallel tasks; worker-tier models only get tasks marked `mechanical`, never architectural decisions. Roles may carry a prose **scheduling hint** ("run after any schema change") that the supervisor reads with judgement, as in noodle's `schedule:` field.

### Task DAG and contracts

```text
Task {
  id, title, role, depends_on[], acceptance: Verifier[],   # executable where possible (E5)
  area: path-globs,                                        # what it may write
  inputs: handles[],                                       # source material, never paraphrase
  budget, priority, attempt
}
TaskResult { task_id, outcome, summary (≤ 2k tokens), artifacts[], evidence[], open_questions[] }
```

- Every task has executable acceptance criteria where possible; a coder task's criteria usually come from a tester task that runs *first*, which gives spec-first (E5) across agents.
- **Vertical slices only (E16):** each task must be demoable or verifiable on its own. The DAG validator rejects horizontal tasks ("all models first, then all handlers") and splits tasks over the size limit (≈ one function or type plus tests, ≤ 2–3 files). Wide refactors are planned as expand → migrate in batches → contract.
- **Alignment (E15):** in interactive mode, the supervisor runs one frontier interview on the goal before decomposing; in autonomous mode it records `assumptions[]` in the case file.
- `TaskSpec` carries `do_not_modify[]` (enforced by permissions) and a `mechanical: bool` flag used by routing.
- **Validator in v0 (`validateDag`, code):** never throws on model input; it returns every problem at once, one line each, as feedback for the planner. It rejects an empty plan, non-object tasks, empty, duplicate or unsafe ids (ids reach branch names and shell commands: `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`), missing or mistyped fields, blank, absolute or `..` area entries, unknown dependencies (with a hint on case mismatches), cycles (printed as a path), and **ownership conflicts**: two tasks with no dependency path between them whose `area` globs can match a common path. Overlap is decided by `globsOverlap`, which is exact for literals, `*`, `?`, `**` and positive `[...]` classes and conservative (reports overlap) for negated classes; `do_not_modify` exclusions are not subtracted. Not yet checked: horizontal slicing and task size.
- **Routing in v0:** a `mechanical` task runs its child Coding Agent with `models.worker` as the author model through `workerAdapter`; the child's reviewer stays on the main tier (`models.reviewer ?? models.main`, main adapter). Each attempt's `tier` and `model` are recorded in `agent.delegated` / `agent.returned` events and in the case file's `runs[].result`.
- Inputs are **handles** (files, issue IDs, findings, branches), so context passes losslessly. Paraphrased hand-offs are how telephone-game drift starts.

### Scheduler (code)
- Runs ready tasks concurrently up to `max_parallel`, subject to the budget.
- **Area leases:** a task may only write within its `area`; overlapping areas run sequentially unless the supervisor marks them merge-safe. This prevents most merge conflicts by construction.
- Priorities follow critical-path length in the DAG.

### Isolation
- One **git worktree + sandbox per writing agent** (E2). Agents can't see each other's uncommitted state, which removes a whole class of race conditions and makes every agent's work reviewable as a branch.

**Isolation rules** (poteto `worktree`, `execute`): nobody edits the integration branch directly; tools take explicit worktree paths and never depend on the current directory; shared state (the blackboard) lives outside worktrees and is never branched.

### Merge queue (P3)
- Like a CI merge queue: rebase the task branch on the integration branch → run task acceptance + affected global tests → fast-forward on green.
- Conflicts go to an **integrator** role with both diffs and both tasks' intent; its resolution passes the same gates.
- Merges are **serialized by a lock**; a dedicated merger role performs them, never the task agents.
- A failing merge returns the task to its agent with the failure evidence and file paths (bounded attempts), not to the supervisor.
- After the frontier is integrated, the integration branch gets a **lens-separated review** (E6), and **one fresh fixer** addresses its findings, instead of every task agent patching in parallel (Pocock `implement-spec`).

### Supervisor (P4)
- Sees the DAG state, task results (summaries only), budget burn and failure evidence.
- May: split a task, retry with a different role/profile/model, add a task (bounded by `max_added_tasks`), drop a task with a reason, or stop.
- May not: write code, merge, or mark criteria as passed. Only gates do that (E9).
- **Never trusts self-reports (E17):** every `TaskResult` is re-derived by code before the supervisor sees it: files changed from `git diff --stat` (checked against `area` and `do_not_modify`), tests re-run in the merge queue, and freshness of what was verified.

### Blackboard
- Typed shared state (`memory/sqlite`): decisions, conventions, interface contracts, findings. Each key has an **owner role**; others read only.
- Writes are events; agents subscribe to keys relevant to their task, which replaces chatty agent-to-agent messaging.
- **A2A** is used only for remote agents (other services exposing agents); local roles use the blackboard and artifacts.

### Scheduling loop

The scheduler follows the loop that poteto's noodle orchestrator uses: **brief** (snapshot project state: backlog, active agents, history, capacity, available roles) → **schedule** (decide orders) → **dispatch** (start agent sessions) → **execute** (each in its own worktree with its role) → **merge**. In HarnessKit the brief is built by code, the schedule is code plus the supervisor's judgement, and completion is signalled by gates, not by an agent saying it's done.

## 4. Case file

```text
OrchestrationCase {
  goal, acceptance: Verifier[],
  dag: { tasks: Task[], edges[], version },        # every re-plan bumps the version
  runs: [{ task_id, attempt, agent_run_id, worktree, outcome, result_ref }],
  merge_queue: [{ task_id, status, gate_results[], conflict? }],
  blackboard_ref, budget: { allocated, spent_by_task },
  supervisor_log: [{ dag_version, action, rationale }],
  final: { integrated_ref, acceptance_results[], review }
}
```

## 5. Profiles

| Knob | standard | elite |
|---|---|---|
| Parallelism | sequential DAG execution (one writer at a time) | parallel with area leases |
| Isolation | single workspace, sequential | worktree + sandbox per agent |
| Integration | direct apply + global tests | merge queue + integrator role |
| Role engines | H.01 standard | H.01 elite for critical-path tasks, standard elsewhere (E7) |
| Supervisor re-planning | retry only | split / reassign / add / drop |
| Final review | single reviewer | independent reviewer on a different model + red-team of acceptance coverage |

There is no `fast` profile: if speed matters more than coordination, use H.01.

## 6. Failure modes

| Failure | Mitigation |
|---|---|
| Orchestration tax exceeds benefit | Published comparison vs. H.01; harness recommends H.01 when its expected gain is low (small DAGs) |
| Telephone-game drift | Handles instead of paraphrase; acceptance criteria travel with tasks |
| Duplicated work | DAG ownership + area leases; blackboard task claims |
| Merge conflicts / integration hell | Leases by construction; merge queue; integrator role with gates |
| Runaway delegation or re-planning loops | `max_depth`, `max_added_tasks`, DAG-version cap, per-task attempt limits, code-enforced budgets |
| Supervisor declaring success | Only gates mark completion; global acceptance on the integrated branch |
| Rubber-stamp review | Reviewer on a different model/strategy, must cite evidence |
| Cross-agent prompt injection | Task results marked untrusted in the supervisor's context; permissions per role |
| Error compounding in long runs | Checkpoint per task; resume from the last good DAG state |

## 7. Eval plan

| Metric | Measures |
|---|---|
| Project completion (global acceptance on integrated branch) | Overall quality |
| **Orchestration tax:** cost ratio and completion delta vs. H.01 elite on the same projects | Whether multi-agent is justified |
| Wall-clock speed-up vs. H.01 | Parallelism benefit |
| Merge-conflict rate; integrator success rate | Isolation and integration design |
| Duplicated-work rate; re-plan count; dropped-task rate | Coordination quality |
| Per-role metrics (inherited from H.01/H.03 evals) | Role engine quality |

**Ablations:** −area leases · −merge queue (direct apply) · −tester-first ordering · single-model vs. mixed-model roles · supervisor re-planning off.
