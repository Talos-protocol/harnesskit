# 05 — Harnesses

Status: **Draft** · Owns: `registry/harnesses/*` · Depends on: runtime (02), primitives (04), adapters (03), elite patterns (08)

| Harness | Doc | Topology | Elite profile in one line |
|---|---|---|---|
| H.01 Coding Agent | [coding-agent.md](coding-agent.md) | Phased pipeline + parallel candidates + selection | Localize → spec-first tests → k diverse candidates → cross-validated selection → independent review |
| H.02 Bug Triage | [bug-triage.md](bug-triage.md) | Workflow with model judgement nodes | Signal fusion → evidence-based dedupe → sandboxed repro ‖ on-demand observability investigation → bisect + onset correlation → grounded, calibrated decision policy |
| H.03 Deep Research | [deep-research.md](deep-research.md) | Orchestrator-workers, iterative waves | Effort-scaled waves → claim graph → gap analysis → section writers → citation alignment → red-team |
| H.04 Multi-Agent Orchestration | [multi-agent.md](multi-agent.md) | Hierarchical supervisor over a task DAG | Typed task DAG → worktree-isolated agents → merge queue with gates → must beat the single-agent baseline |

---

## Shared anatomy

Every harness, in every language and profile, has the same five parts.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ 1. PHASES        ordered stages; each marked [code] or (model); each ends   │
│                  at a ground-truth gate (08 E9)                             │
│ 2. CASE FILE     externalized structured state (08 E8), JSON, versioned;    │
│                  the only thing that crosses context resets                 │
│ 3. ACI           the harness's tool surface, designed per 08 E3             │
│ 4. PROFILES      fast / standard / elite = which patterns run, with what    │
│                  compute (08)                                               │
│ 5. EVAL PLAN     suite + metrics + the ablations that justify each pattern  │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Case file

Each harness defines a typed case file (`.harness/case/<run_id>.json`) in `spec/harnesses/<name>.schema.json`. Rules:

- written only through narrow tools or harness code, never by free-form model edits;
- every field change is a trajectory event, so the case file can be rebuilt from the trajectory;
- it is the seed of every new context segment, together with the task and the current phase.

### Phase contract

```text
Phase {
  id, kind: "code" | "model" | "mixed",
  input:  CaseFile slice,
  output: CaseFile patch (schema-validated),
  gate:   Verifier[]            # must pass to advance
  on_fail: "retry" | "replan" | "fork" | "escalate" | "finish_failed"
  budget: Budgets               # share of the run budget
}
```

Phases are composed with the workflow combinators from 04 §3. A phase with `kind: "model"` runs the runtime loop (02) with a phase-specific prompt and tool subset. **Tools are scoped per phase**: a localization phase can't edit files, and a review phase can't change the diff.

### Install layout

```
harness/<name>/
├── harness.config.(ts|py|toml)   # models, profile, budgets, policies, verifiers
├── prompts/
│   ├── system.md                 # shared role + operating principles
│   └── phases/<phase>.md         # one prompt per model phase
├── phases/                       # one module per phase
├── case.(ts|py|rs)               # case file types (generated from spec) + narrow update tools
├── <name>.(ts|py|rs)             # composition: phases + gates + profiles (target: < 400 lines)
└── evals/                        # suite pointer + local smoke tasks
```

### Shared configuration shape

```toml
# harness.toml (Rust) — same fields as harness.config.ts / harness_config.py
[harness]
name    = "coding"
profile = "standard"            # fast | standard | elite

[models]                        # roles, not providers; any ModelRef works
main     = "anthropic:claude-opus-5-5"
worker   = "anthropic:claude-haiku-5-5"
reviewer = "anthropic:claude-sonnet-5-5"   # differs from main to avoid shared blind spots
selector = "anthropic:claude-opus-5-5"

[models.options.main]
effort = "high"

[budgets]
max_cost_usd     = 20.0
max_wall_clock_s = 3600

[profile.elite]                 # overrides applied when profile = "elite"
candidates       = 5            # E1
fork_on_failure  = true         # E2
review_rounds    = 2            # E6

[security]
sandbox = "container"
ask     = ["shell_run(cmd~'^git push')", "*(destructive && open_world)"]
```

### Model agnosticism in harnesses

- Prompts never mention a provider or model name.
- Phases declare capability needs (e.g. the selector *prefers* `structured_output`); fallbacks come from 03 §2.
- Roles (`main`, `worker`, `reviewer`, `selector`, `judge`) map to models in config. The eval matrix runs each role assignment across providers.
- Diversity for E1 and E6 is drawn from the **set of configured models**, so a multi-provider setup gets cross-model diversity automatically.
