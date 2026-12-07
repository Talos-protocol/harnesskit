# orchestrate

Plan DAGs that every harness shares (design doc 16 §3.7): **validate a plan before anything runs, execute it durably, replan around failures, and render it**.

```ts
import { validatePlan, executePlan, renderPlan, planToJson, planToMermaid } from "../orchestrate/index.ts";
```

## A plan

A plan is data. Each node names a catalog step and binds every input the step declares to `"<nodeId>.<output>"`, `"$input.<name>"` or, in a map node, `"$item"`. The edges follow from those bindings.

```ts
const catalog: StepCatalog = {
  "research.split": { inputs: ["goal"], outputs: ["questions"], listOutputs: ["questions"], description: "Split the goal", estimateMs: 2_000 },
  "web.search":     { inputs: ["question"], outputs: ["notes"], description: "Search one question", estimateMs: 8_000 },
  "docs.read":      { inputs: ["goal"], outputs: ["notes"], description: "Read internal docs", estimateMs: 5_000 },
  "notes.merge":    { inputs: ["web", "docs"], outputs: ["notes"], description: "Merge notes", estimateMs: 1_000 },
  "claims.check":   { inputs: ["notes"], outputs: ["verdict"], description: "Check claims", estimateMs: 6_000 },
  "report.write":   { inputs: ["notes", "verdict"], outputs: ["report"], description: "Write the report", estimateMs: 4_000 },
};

const plan: Plan = {
  id: "research-42",
  goal: "Compare durable-execution engines for the platform design doc",
  inputs: ["goal"],
  nodes: [
    { id: "split",  kind: "task",          step: "research.split", inputs: { goal: "$input.goal" }, role: "main" },
    { id: "search", kind: "map",           step: "web.search",     inputs: { question: "$item" }, over: "split.questions", role: "worker" },
    { id: "docs",   kind: "task",          step: "docs.read",      inputs: { goal: "$input.goal" }, role: "worker" },
    { id: "merge",  kind: "join",          step: "notes.merge",    inputs: { web: "search.notes", docs: "docs.notes" }, role: "main" },
    { id: "check",  kind: "fanout_select", step: "claims.check",   inputs: { notes: "merge.notes" }, k: 3, role: "reviewer" },
    { id: "write",  kind: "task",          step: "report.write",   inputs: { notes: "merge.notes", verdict: "check.verdict" }, role: "main" },
  ],
};
```

`renderPlan(plan, undefined, { catalog })`:

```
╭─ research-42 ──────────────────────────────────────────────── planned · 0/6 ─╮
│ Compare durable-execution engines for the platform design doc                │
╰──────────────────────────────────────────────────────────────────────────────╯
      NODE    KIND        ROLE      STEP             TIME  COST
 ○   ▸split   task        main      research.split  ~2.0s
 ○   ▸search  map         worker    web.search      ~8.0s
 │ ○  docs    task        worker    docs.read       ~5.0s
 ├─╯
 ○   ▸merge   join        main      notes.merge     ~1.0s
 ├─╮
 │ ○ ▸check   select k=3  reviewer  claims.check    ~6.0s
 ├─╯
 ○   ▸write   task        main      report.write    ~4.0s
 ──────────────────────────────────────────────────────────────────────────────
  ○ 6 pending
  ▸ critical path  split → search → merge → check → write  ~21s
```

The same plan mid-run, after `docs_v1` failed and a replan replaced it with `docs` (the golden snapshot in `test/orchestrate-render.test.ts`):

```
╭─ research-42 ──────────────────────────────────────────────── running · 4/6 ─╮
│ Compare durable-execution engines for the platform design doc                │
╰──────────────────────────────────────────────────────────────────────────────╯
      NODE    KIND        ROLE      STEP             TIME    COST
 ✔   ▸split   task        main      research.split   1.8s  $0.012
 ✔   ▸search  map 4/4     worker    web.search       9.3s  $0.164
 │ ✔  docs    task        worker    docs.read        4.2s  $0.051
 ├─╯
 ✔   ▸merge   join        main      notes.merge     950ms  $0.008
 ├─╮
 │ ◉ ▸check   select 2/3  reviewer  claims.check        …  $0.243
 │ │ ├ candidates ✔ ◉ ✖
 │ │ ╰ #2 ✖ verifier timed out
 ├─╯
 ○   ▸write   task        main      report.write    ~4.0s

 ↻ docs_v1  replaced by a replan · docs index unavailable (HTTP 503)
 ──────────────────────────────────────────────────────────────────────────────
  ✔ 4 done  ◉ 1 running  ○ 1 pending  ↻ 1 replanned      12s · $0.482 · 1 replan
  ▸ critical path  split → search → merge → check → write  ~22s
```

Lanes run top to bottom in execution order, like `git log --graph`. Glyphs: `○` pending, `◉` running, `✔` done, `✖` failed, `⊘` skipped, `↻` replanned. `▸` marks the critical path: the longest path by actual durations where known and estimates elsewhere. `~` marks an estimate. Pass `{ width, color: true }` for a TTY. No line is ever wider than `width`, and turning color off only removes the escape codes.

## Validate

`validatePlan(plan, catalog)` returns **every** problem, never just the first, as `{ code, nodeId?, message, related?, path? }`. It never throws, so it can check a planner model's raw tool call; each `message` is phrased so it can go straight back to that model.

| Area | Codes |
|---|---|
| Shape | `malformed_plan` `malformed_node` `invalid_id` `duplicate_id` `unknown_kind` `unknown_step` (suggests the nearest step) |
| Data flow | `bad_reference` `missing_node` `undeclared_output` `unbound_input` `unknown_input` `unknown_plan_input` `item_outside_map` |
| Graph | `cycle` (with `path`) `unreachable` `dangling` `no_terminal` `multiple_terminals` (unless `terminals` is declared) `terminal_has_consumers` |
| Kinds | `map_without_over` `map_over_not_list` `over_without_map` `fanout_k` (k ≥ 2) `k_without_fanout` `join_arity` (≥ 2 producers) |
| Ownership | `invalid_owns`; `ownership_overlap` when nodes with no dependency path between them own overlapping globs |
| Budget | `budget_invalid` `budget_exceeds_plan` `deadline_exceeds_plan` `deadline_below_estimate` `deadline_infeasible` |

## Execute

```ts
const result = await executePlan(plan, {
  ctx,                       // the run's journal: a DurableContext, or from a recipe { runId: s.runId, replaying: true, activity: s.step }
  catalog,
  input: { goal: "…" },
  concurrency: 4,
  runNode: (node, inputs, signal, info) => runChildSession(node, inputs, { signal, key: info.key }),
  select: (node, candidates) => pickByVerifier(candidates),            // fanout_select
  replan: ({ plan, state, failed, unfinished, problems }) => planner(…),  // → replacement nodes
  fallback: ({ reason }) => singleAgent(goal),
  onEvent: (e) => ui.update(e),
});
```

- **Scheduling.** Ready units wait in a queue ordered by the longest remaining estimated path, then by id; at most `concurrency` run at once. A map node runs one unit per item, and its outputs become lists in item order. A `fanout_select` node runs k candidates and then the selector.
- **Deadlines and caps.** `budget.deadlineMs` aborts the unit's `AbortSignal` and fails it, even when the runner ignores the signal. A unit that reports a cost over `budget.maxCostUsd`, or omits a declared output, fails too.
- **Durability.** Each unit completion is one `ctx.activity("orchestrate.unit")` whose recorded result names the unit that finished. On replay nothing re-runs: the scheduler is a pure function of recorded completions, so the same plan and results give the same journal. Units that were in flight at a crash run again with the same `info.key`. Replans and the fallback are activities too. No new journal event types.
- **Replanning.** After a failure no new node starts, but nodes already running finish. Then `replan` receives the finished state and returns replacement nodes for the unfinished part. Done nodes stay: the replacement may read them but not redefine them. The merged plan is validated again, and a rejected attempt is retried with its `problems`. After 2 bad replans (invalid, thrown, or whose new nodes fail again), the executor calls `fallback`, or throws `PlanFailed` (`code`: `invalid_plan`, `node_failed`, `replan_exhausted`, `fallback_failed`, `budget_exceeded`, `stalled`).
- **Events.** `onEvent` gets `PlanEvent`s (`node.started`, `unit.completed`, `node.selected`, `replan.applied`, …). Each carries `replayed: true` when it was rebuilt from the journal.

## Export

- `planToJson(plan, state?)` is a versioned view model for a web trace viewer: nodes with lane, level, status, timing, cost and critical flag, plus edges, replaced nodes and totals.
- `planToMermaid(plan, state?)` draws a flowchart for docs. The shape shows the kind (box, subroutine, hexagon, stadium), the class shows the status, and thick links mark the critical path.
