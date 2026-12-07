# DAG fields: today's task, the orchestrate node

Read in step 5, or when the run uses the `orchestrate` plan format (doc 16 §3.7).

| Concept | Multi recipe task (today) | Orchestrate `PlanNode` |
|---|---|---|
| Node | `id`, `title`, `objective` | `id`, `kind: "task"`, `step` (catalog id) |
| Typed inputs | `depends_on: [ids]`, interface named in `objective` | `inputs: {"limiter": "limiter.module"}` (`<nodeId>.<output>` or `$input.<name>`) |
| File ownership | `area: [globs]`, `do_not_modify: [globs]` | `owns: [globs]` |
| Check | `acceptance_command` | the step's own gate |
| Role / tier | `mechanical: true` routes to the worker tier | `role: "worker"` |
| Budget | `maxAttempts` (default 2) per task, child `taskProfile` | `budget: {maxSteps, maxCostUsd, deadlineMs}` |
| Fan-out | (not in v0) | `kind: "map"` with `over`, `kind: "fanout_select"` with `k` |

Example task:

```json
{"id": "limiter", "title": "Token-bucket limiter", "mechanical": false,
 "objective": "Add src/limit/bucket.ts exporting class RateLimiter { take(key: string): boolean } with capacity and refill per second.",
 "depends_on": [], "area": ["src/limit/**", "test/limit/**"],
 "do_not_modify": ["package.json", "pnpm-lock.yaml"],
 "acceptance_command": "node --test test/limit/bucket.test.ts"}
```

The acceptance test file may not exist yet: a missing file fails, which is the
point. The worker's coding run writes it in its specify phase.
