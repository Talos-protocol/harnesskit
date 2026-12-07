# HarnessKit — Architecture Overview

Status: **Draft for review** · Spec version: `harnesskit/0.1` · Date: 2026-12-06

HarnessKit is a library of source-owned, model-agnostic agent-harness components and complete harness architectures, implemented natively in **TypeScript, Python and Rust**, each proven by reproducible evals.

This set of documents defines the architecture before any code is written.

| Doc | Covers |
|---|---|
| **00 — Overview** (this file) | Goals, layers, glossary, design principles, decision log |
| [01 — Spec & Protocol](01-spec-and-protocol.md) | The language-neutral contract: messages, tools, events, capabilities, harness process protocol |
| [02 — Runtime](02-runtime.md) | The execution loop: state machine, hooks, budgets, errors, checkpoints, context pipeline |
| [03 — Model Adapters](03-model-adapters.md) | Model agnosticism: adapter contract, capability model, provider mappings, record/replay |
| [04 — Primitives](04-primitives.md) | The eight component categories: interfaces, variants, trade-offs |
| [05 — Harnesses](05-harnesses/README.md) | Shared anatomy + one architecture doc per harness: [Coding Agent](05-harnesses/coding-agent.md), [Bug Triage](05-harnesses/bug-triage.md), [Deep Research](05-harnesses/deep-research.md), [Multi-Agent](05-harnesses/multi-agent.md) |
| [06 — Evals](06-evals.md) | Four eval layers, task suites, graders, runner, statistics |
| [07 — Repository & Distribution](07-repo-and-distribution.md) | Monorepo, codegen, registry, CLI, CI, release |
| [08 — Elite Patterns](08-elite-patterns.md) | The 17 cross-cutting techniques behind the elite profiles, each with evidence and a proof obligation |
| [09 — Practitioner Skills](09-practitioner-skills.md) | Techniques adopted from Matt Pocock's and Lauren Tan's (poteto) agent skills, and where each lands |
| [10 — Layers & Guarantees](10-layers-and-guarantees.md) | Every layer (L1–L9, X1–X3), how a run flows through them, the promise ledger, reproducibility levels R0–R3 |
| [11 — Environments](11-environments.md) | Environment detection (ADR-015): probe, fingerprint and env hash, drift, sandbox drivers that reuse the user's image, determinism controls, Bug Triage repro capsules |
| [12 — Durable Execution](12-durable-execution.md) | Journal, replay-safe orchestration, side-effect classes, executors, leases, timers and approvals, versioning, crash-injection conformance |
| [13 — Memory](13-memory.md) | Tiers M0–M5, write and read paths, versioned snapshots, blackboard, per-agent use, poisoning and privacy controls, memory evals |
| [14 — Agent-agnostic](14-agent-agnostic.md) | Embedded vs host-driven mode and their guarantees, per-host integration matrix, `harnesskit init --agent`, MCP tool surface per harness, OpenAI / Gemini / OpenAI-compatible adapter plan, host smoke tests ([research notes](14-agent-agnostic.sources.md)) |
| [15 — Harness Kernel](15-harness-kernel.md) | The harness as the product (ADR-016): `defineHarness`, `HarnessSession`, the embedded and service drivers, one journal for both (positional replay plus idempotent request commands), guarantees per driver, how recipes are written, porting notes for triage, research and multi |
| [16 — Platform Packages](16-platform-packages.md) | One shared platform plus thin recipes (ADR-017): package layout and import rule, contracts for skills (content and runtime), tools, blob store, context, memory, orchestration, verify, serve and hosts |

---

## 1. Goals

1. **Source-owned.** Everything with an opinion (loops, prompts, policies, harnesses) is copied into the user's repository and is theirs to edit. No mandatory hosted runtime.
2. **Model-agnostic without lowest-common-denominator.** Harnesses run on any supported provider, while still using each model's best features through capability detection.
3. **Three first-class languages.** TypeScript, Python and Rust implementations are idiomatic in their language and **behaviourally identical**, proven by a shared conformance suite.
4. **Evidence over claims.** Every harness ships with an eval suite. Published numbers are reproducible from a single command, with raw trajectories.
5. **Observable by default.** Every run produces an append-only trajectory that can be inspected, replayed, resumed and graded.

## 2. Non-goals

- A hosted agent platform, dashboard, or proprietary execution layer.
- A framework that hides prompts. Every prompt is a plain file in the user's repo.
- Supporting every provider feature in the shared types. Provider-only features are reached through typed escape hatches, not the core model.
- Bindings over a shared native core (see ADR-001).

## 3. Layered architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│ HARNESSES         coding · bug-triage · deep-research · multi-agent      │  copied into user repo
├──────────────────────────────────────────────────────────────────────────┤
│ PRIMITIVES        context · memory · execution · routing · tools ·       │  copied into user repo
│                   security · reliability · evaluation                    │
├──────────────────────────────────────────────────────────────────────────┤
│ RUNTIME           loop state machine · hooks · budgets · checkpoints ·   │  copied into user repo
│                   context pipeline · tool executor                       │
├──────────────────────────────────────────────────────────────────────────┤
│ ADAPTERS          anthropic · openai · google · openai-compatible ·      │  copied into user repo
│                   cassette (record/replay)                               │
├──────────────────────────────────────────────────────────────────────────┤
│ CORE (dependency) generated spec types · canonical JSON · trajectory     │  thin package per language
│                   writer/reader · harness protocol server                │  (npm / PyPI / crates.io)
└──────────────────────────────────────────────────────────────────────────┘
        ▲ generated from                         ▲ verified by
   spec/ (JSON Schema, protocol docs)      conformance/ + evals/  (shared, language-neutral)
```

Dependencies only point downward. A primitive never imports a harness; an adapter never imports a primitive.

## 4. Glossary

| Term | Meaning |
|---|---|
| **Harness** | A composition of runtime + primitives + prompts + config that takes a task to a verified outcome. |
| **Primitive** | A single registry component implementing one interface (e.g. a context policy, a memory store). |
| **Runtime / loop** | The execution engine that alternates model steps and tool execution. |
| **Adapter** | Binding from the normalized spec to one model provider's API. |
| **Step** | One model call plus the tool calls it requests. |
| **Run** | One execution of a harness on one task. |
| **Trajectory** | The append-only event log of a run (JSONL). The source of truth for replay, resume and grading. |
| **Segment** | A contiguous, append-only stretch of conversation. Context resets start a new segment rather than editing an old one. |
| **Capability** | A feature flag describing what a specific model supports (parallel tools, structured output, reasoning mode...). |
| **Cassette** | Recorded model responses keyed by the canonical hash of the normalized request. Shared across languages. |
| **Grader** | A function that scores a run's outcome (tests pass, exact match, rubric judgement...). |
| **Task suite** | A versioned set of eval tasks with fixtures, graders and dev/test splits. |

## 5. Design principles

Derived from published harness-engineering guidance (references in §7) and from the product promise.

1. **Simplest thing that works.** Use deterministic code (a workflow) wherever the path is known; use a model-directed loop only where it is not. Every harness documents which parts are which.
2. **Ground truth every step.** The loop only advances on environmental feedback: tool results, test output, verifier verdicts. Never on the model's own claim of success.
3. **Tools are an interface for the model.** Few, consolidated, namespaced tools; token-efficient results; actionable errors; mistake-proof arguments (absolute paths, explicit IDs).
4. **Context is a budget.** The smallest set of high-signal tokens. Prefer just-in-time retrieval by handle over pre-loading; reset with structured notes rather than unbounded growth.
5. **History is append-only.** Providers increasingly bind reasoning state to the exact conversation that produced it. The runtime never rewrites past turns; context changes go through sanctioned operations (02 §6).
6. **Verify before done.** A harness finishes on a verifier's verdict, not on `end_turn`. Long tasks keep an external, structured record of what is done (feature lists, progress files) so a fresh context cannot declare premature victory.
7. **Everything is replayable.** Any run can be re-executed deterministically from its cassette; any test that needs a model uses a cassette.
8. **No hidden behaviour.** Prompts are files, defaults are visible in config, and every model and tool interaction appears in the trajectory.

## 6. Decision log (ADRs)

| # | Decision | Rationale | Consequence |
|---|---|---|---|
| ADR-001 | **Native implementation per language, spec-first.** No shared native core with bindings. | Users must own readable, editable source in their own language. Bindings break that promise. | Three codebases. Drift is controlled by generated types (07), a shared conformance suite (06) and shared cassettes (03). |
| ADR-002 | **The trajectory is the source of truth** (event-sourced runs). | One artefact powers observability, resume, replay, grading and published benchmark traces. | Every runtime action must emit an event; state is derivable from events. |
| ADR-003 | **Append-only conversation history** with explicit segments. | Required by providers that bind reasoning to conversation history; also makes runs auditable. | Context management uses provider-native compaction/clearing or segment resets; never in-place edits. |
| ADR-004 | **Capability-based model abstraction** + opaque passthrough + typed `provider_options`. | Avoids lowest-common-denominator types while staying portable. | A maintained capability table per model; harnesses declare required capabilities. |
| ADR-005 | **Harness process protocol** (JSONL over stdio) for evals. | One eval runner grades all three languages identically. | Each language ships a protocol server in core. |
| ADR-006 | **Workflows before agents.** | Deterministic paths are cheaper, faster and more reliable. | Harness docs mark each stage as `code` or `model`. |
| ADR-007 | **Cassettes for all automated tests**; live model calls only in eval layers 3–4. | Free, deterministic CI; cross-language parity checks. | Requests must canonicalise identically in all languages (RFC 8785 JSON). |
| ADR-008 | **Thin dependency, thick copy.** Only spec types, canonical JSON, trajectory IO and protocol server are a package; everything else is copied. | Stable plumbing stays upgradeable; opinions stay owned. | Core must be small and rarely change; it is versioned with the spec. |
| ADR-009 | **CLI written in Rust**, distributed via npm, PyPI and crates.io. *Language choice superseded by ADR-013.* | Single binary, identical behaviour for all three ecosystems. | Registry logic lives in one place. |
| ADR-010 | **Every harness ships `fast` / `standard` / `elite` profiles** over the same interfaces. | Quality and cost trade off differently per use case; the site publishes the curve. | Patterns must be individually switchable; evals run per profile. |
| ADR-011 | **A pattern earns default status only by winning its ablation** (08 proof obligations). | "Engineering over guesswork": published techniques motivate patterns, our evals decide. | Every pattern ships with its ablation in the harness eval plan. |
| ADR-012 | **Compute only where verification can use it.** Coverage patterns (more candidates) are enabled only together with a selection pattern. | Accuracy = coverage × selection; unselectable candidates are waste. | Elite profiles always pair E1/E2 with verifier-led selection. |
| ADR-013 | **Product CLI in TypeScript, not Rust** (supersedes ADR-009's language choice). `cli/`, npm package `harnesskit`, run by Node's type stripping. | The registry's copy-paste items are TypeScript source, and Node is already required to run them, so a Node CLI adds no toolchain for users. Users get one toolchain (`npx harnesskit add`, then `node` runs what was copied). The CLI imports the TS harnesses directly for `run`, `runs` and `repro` instead of re-implementing journal reading in another language. This matches the shadcn model users already know (a Node CLI copying source into the project). | The npm package ships compiled JS (Node will not type-strip under `node_modules`); inside the monorepo the sources run as-is. Python and Rust users need Node for the CLI until per-language registries exist. A single Rust binary stays possible as a later packaging of the same command surface (`help --json` is the contract), not a rewrite. |
| ADR-014 | **Agent-agnostic: any model provider, any host agent** ([14](14-agent-agnostic.md)). Two modes. *Embedded*: our runtime drives, on any provider through adapters (OpenAI Responses, then OpenAI-compatible endpoints, then Gemini; Bedrock, Vertex and Azure later). *Host-driven*: the user's own agent (Claude Code, Codex, Cursor / Grok Build, Copilot, Antigravity, Devin Desktop, Gemini CLI, Cline, Roo) drives through our MCP server plus skills and rules, set up by `harnesskit init --agent <host>`. | Developers already have an agent and a model they trust; a harness that only works inside its own loop reaches few of them. Host mode can't intercept the host's own edit and shell tools, so its guarantees must come from what we control: gates run server-side in our MCP tools, phase order enforced by the server's state machine, a git-diff backstop for tampering, and host-native pre-tool hooks where they exist. | Two documented guarantee levels in host mode (G1 server-gated on every host, G2 hook-enforced where the host has blocking hooks); host-mode runs are labelled `driver: host:<id>` and R0, never mixed with embedded benchmarks. The spec gains opaque sidecars on text and tool-call parts (`harnesskit/0.2`), and the runtime only switches models at turn boundaries with no pending tool calls. `init` writes portable files once (AGENTS.md, `.agents/skills/`) plus thin per-host config, and each host needs a smoke test before it is listed as supported. |
| ADR-015 | **HarnessKit detects environments; it does not manage them.** The harness runs wherever the user's agent runs (laptop, devcontainer, cloud VM, CI). HarnessKit detects what that environment provides, records a fingerprint (`env_hash`, `env.json`) in every run and repro capsule, reports drift by severity (code / toolchain / deps / platform), and can reuse an environment definition the repo already has (a `devcontainer.json` image, an image the user builds) as an optional container driver. The EnvSpec (`env.toml`), `env.lock`, image builder and package mirror proposed in an earlier draft of 11 are **dropped**. | Users already own their toolchains, images, secrets and services, and already declare them (`.nvmrc`, `engines`, lockfiles, `rust-toolchain.toml`, `.tool-versions`, devcontainers, Dockerfiles, CI). A HarnessKit-only environment format would duplicate those and drift from them; a builder and mirror would make us responsible for base images, CVEs, registries and caches for every user, which contradicts "source-owned, no mandatory hosted runtime" (§1). What a harness actually needs is to know where it runs and to say honestly when that changed, so a repro that stops failing is not credited to the code when the toolchain moved. | `ts/src/env/` (probe, fingerprint, drift) ships instead of a builder; `harnesskit env show/diff`, an Environment section in `doctor`, and `repro run` verdicts `reproduces` / `fixed` / `env-drift` / `flaky` with `--at-recorded`. Reproducibility claims are bounded by the user's environment: R2 means re-running in an environment with the same `env_hash`, not rebuilding one. Devcontainers that build their own image must be built by the user. 11 is rewritten accordingly. |
| ADR-016 | **The harness is the product: kernel, drivers, recipes** ([15](15-harness-kernel.md)). The *harness* is everything around an agent's decisions: phases and the state machine, tools per phase, guards, gates, submission schemas, budgets, the durable journal, sandbox and environment fingerprint, redaction, the case file, telemetry. It lives in one kernel (`defineHarness` + `HarnessSession`). The *agent* plugs in through drivers: `embedded` (our loop and a model adapter), `service` (an external agent over MCP or HTTP, calling `callTool` / `submit` / `verify` / `finish` with request ids), later SDK middleware and wrap. The four agents become *recipes* written only against the kernel API. | Users already have agents. What they lack is the verified process around them: spec-first, gates that cannot be talked past, tamper backstops, durable runs. A harness that only works inside its own loop reaches few of them, and four hand-wired agents duplicated the same machinery four times. One kernel makes every guarantee available to every driver, and documents exactly which ones need our loop (14 §2). | One journal format for both drivers: positional replay throughout, with service-mode requests journaled as commands (`signal.received`, `session.request`) and responses rebuilt by folding the journal, so retries are idempotent and an interrupted request completes on reopen. No new event types (`harnesskit/0.1` unchanged). Recipes keep their public entry points as thin wrappers (`runCodingAgent` = session + embedded driver). Guarantees differ per driver and are listed per row (15 §6). Recipe authors follow replay-safety rules (15 §5.5). The Coding Agent's journal moves bootstrap before intake and records `driver` (version 0.2.0). |
| ADR-017 | **Platform packages, and skills as the differentiator** ([16](16-platform-packages.md)). HarnessKit is one shared platform plus thin recipes. Everything generic is a package under `ts/src/<package>/` with a public `index.ts` (kernel, durable, storage, tools, context, memory, orchestrate, skills, verify, serve, hosts), and packages import each other only through that `index.ts`. A recipe is a **skill pack + a phase graph + its domain gates**. The skill packs in `skills/<harness>/` and `skills/shared/` are the source of truth for process knowledge: Agent Skills format plus a `metadata.harnesskit` block naming the phase, gates, guards and tools each skill drives, compiled into every host's skill folder and loaded by the kernel in embedded mode. | Every host already has a loop, a model and edit and shell tools; what none of them ships is the verified process (spec-first, reproduce before fixing, quote before claiming) and a way to check it was followed. Skills carry that process into any host; the server-side gates whose ids the skills name make it checkable rather than advisory. Four hand-wired harnesses duplicated routing, memory, context and plan execution, so each fix landed four times. | Each package has its own tests and contract (16 §3) and its own registry item, so it can be copied alone. A skill's gate ids must be recorded by its harness or listed as pending (`ts/test/skills-gate-coverage.test.ts`); `harnesskit skills lint` enforces completion criteria and the named `hk_*` call for every gated step. Recipes shrink to phase graphs and domain gates; `ts/src/harnesses/<name>/` stay as re-export shims. Splitting packages into npm workspaces later is a mechanical move. |

## 7. References

- Anthropic, *Building effective agents* (Dec 2024): workflow patterns (prompt chaining, routing, parallelization, orchestrator-workers, evaluator-optimizer), agents as tool-using loops with environmental feedback, stopping conditions, agent-computer interface design.
- Anthropic, *Writing effective tools for agents* (Sep 2025): tools as contracts, consolidation, namespacing, concise/detailed response formats, token-efficient outputs, eval-driven tool iteration.
- Anthropic, *Effective context engineering for AI agents* (Sep 2025): attention budget, just-in-time retrieval, compaction, structured note-taking, sub-agents returning condensed summaries.
- Anthropic, *Effective harnesses for long-running agents* (Nov 2025): initializer vs. worker sessions, JSON feature lists, progress files, git checkpoints, end-to-end self-verification, the premature-victory failure mode.
- Anthropic, *How we built our multi-agent research system* (Jun 2025): lead + parallel sub-agents, delegation briefs, effort-scaling rules, citation step, small early eval sets, end-state evaluation.
- Xia et al., *Agentless* (2024); Yang et al., *SWE-agent* (2024); Ehrlich et al., *CodeMonkeys* (2025): hierarchical localization, agent-computer interfaces, reproduction-test validation, test-time compute scaling with selection.
- Matt Pocock, `mattpocock/skills` and Lauren Tan (poteto), `poteto/noodle` + related repos: alignment interviews, vertical slices, feedback-loop-first debugging, lens-separated cross-model review, worktree isolation, structural learning (see 09).
- Model Context Protocol (tool annotations, transport) and Agent2Agent protocol for inter-agent messaging.

## 8. Open questions for review

1. **Python async only, or sync wrappers too?** Proposal: async core, thin sync facade generated per public entry point.
2. **Minimum Rust async runtime.** Proposal: tokio only for v0.
3. **Where embeddings live** (semantic memory, dedupe). Proposal: an `Embedder` interface with provider adapters, kept out of the core.
4. **First non-Anthropic provider.** Proposal: OpenAI (Responses API), then the OpenAI-compatible adapter for open-weight models, then Google. *Adopted in ADR-014; order and opaque-part handling in [14 §7](14-agent-agnostic.md).*
5. **Licence.** Undecided; must be settled before the first public release.
