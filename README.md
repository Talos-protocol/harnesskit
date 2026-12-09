# HarnessKit

Open-source infrastructure for building reliable AI agent harnesses: composable, source-owned components, complete harness architectures and reproducible benchmarks, in **TypeScript, Python and Rust**.

> Status: early development. Foundation in all three languages; a shared platform and four agents in the TypeScript reference, usable from our own loop or from the agent you already have (Claude Code, Codex, Cursor, Copilot, Antigravity, Devin). Not ready for production use. See [Status](#status).

## Layout

| Path | Contents |
|---|---|
| `docs/design/` | Architecture design docs (start at `00-overview.md`) |
| `spec/` | Language-neutral spec: JSON Schemas, canonical JSON rules, test vectors |
| `conformance/` | Shared cases every language implementation must pass byte-for-byte |
| `ts/` | TypeScript reference implementation: platform packages in `ts/src/<package>/`, recipes in `ts/src/recipes/` |
| `skills/` | Skill packs: the process each harness follows, compiled into host agents' skill folders |
| `python/` | Python implementation |
| `rust/` | Rust implementation |
| `cli/` | `harnesskit` product CLI (init, add, diff, run, runs, memory, engine, serve, hook, repro, env, eval, doctor) |
| `registry/` | Component registry: item manifests and schemas, built from `ts/src` |
| `evals/` | Eval suites (L3), component-eval results and `results/latest.json` |
| `capabilities/` | Provider model ids and pricing used for cost accounting |
| `site/` | Website (Next.js) and its verification harness (`site/harness/`) |

## How it fits together

HarnessKit is one shared platform plus thin recipes ([doc 16](docs/design/16-platform-packages.md), ADR-017):

- **Platform packages** (`ts/src/<package>/`, each with a public `index.ts`): the **kernel** (`defineHarness`, `HarnessSession`, drivers, a library of phases and guards) on **durable** journals, with **storage** (content-addressed blobs), **tools** (definitions, phase-scoped routing, capabilities, output offload), **context** (the per-call context pipeline), **memory** (notes, playbooks, episodes behind a write gate), **orchestrate** (plan DAGs), **skills** (load, lint, compile), **verify** (shared gates), **serve** (MCP server and hooks) and **hosts** (`init --agent`).
- **Recipes** (`ts/src/recipes/<name>/`): coding, triage, research and multi. Each is a phase graph and its domain gates on the kernel.
- **Skill packs** (`skills/<harness>/`, `skills/shared/`): the process each phase follows, with a checkable `Done when:` on every step and the gate that checks it.
- **Two ways to run a harness.** *Embedded*: `harnesskit run` drives it with our loop on any model provider. *Host mode*: `harnesskit init --agent <host>` lets your agent drive it through the MCP server, with the skills installed and a pre-tool hook guarding edits.

## Development

```bash
make test          # all languages
make conformance   # cross-language conformance
```

## The CLI

Requires Node 22.18+, git, and `ANTHROPIC_API_KEY` for live runs. The CLI is not published to npm yet; run it from a checkout:

```bash
(cd ts && pnpm install) && (cd cli && pnpm install)
alias harnesskit="node $PWD/cli/src/index.ts"   # or: cd cli && pnpm link --global

harnesskit init                       # writes harnesskit.json in your project
harnesskit add coding-harness         # copies source into harness/, rewrites imports
harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
harnesskit runs ls                    # runs journaled under .harness/runs/
harnesskit runs resume <run-id>       # resume a crashed run from its journal
harnesskit runs show <run-id> --plan  # a multi or research run's plan DAG
harnesskit init --agent claude-code   # or codex, cursor, copilot, antigravity, devin: host mode
harnesskit memory review              # memory proposals waiting for a human
harnesskit engine status              # the native engine (code context + memory) and what it stores here
harnesskit eval run coding-tasks --sanity oracle
harnesskit doctor
```

### Code context and memory

Every harness gets a deterministic code index and project memory from a native engine (`rust/crates/hk-engine`; docs [20](docs/design/20-context-engine.md) and [21](docs/design/21-memory-engine.md)): the `code_index` tool (locate, map, symbol, expand, slice) in every recipe, the triage pre-pass and repository maps, and memory (notes, playbooks, past runs) behind a write gate. Memory is stored in SQLite at `.harness/memory/memory.db`, readable with any SQLite tool; the code index lives in `.harness/index/`. In host mode, `init --agent` also registers the `harnesskit-engine` MCP server, so Claude Code, Codex or Cursor get `context_pack`, `code_locate`, `memory_search`, `memory_remember` and the rest. From a checkout the engine builds itself on first use when `cargo` is installed (or run `make engine`); TypeScript and Python use it through `ts/src/engine` and `harnesskit.engine` without touching Rust.

See [`cli/README.md`](cli/README.md) for every command, and `harnesskit help --json` for the machine-readable reference. `ts/src/cli.ts` is the older minimal entry point and still works.

Defaults: `anthropic:claude-opus-5-5` main, `anthropic:claude-sonnet-5-5` reviewer, `anthropic:claude-haiku-5-5` worker. Server-side refusal fallbacks are on. Add `--cassette run.cassette --cassette-mode record` to record model I/O and `replay` to re-run offline. Re-running with the same `--run-id` resumes a crashed run from its journal.

## Status

| Area | State |
|---|---|
| Spec (`harnesskit/0.1`), canonical JSON, test vectors | Done |
| Durable journal + positional replay, side-effect classes, reconcile, unknown-outcome suspension | Done in TS, Python, Rust |
| Runtime loop, tools, budgets, hooks | Done in TS, Python, Rust |
| Conformance: golden trajectories, crash at every position, cross-language resume | Done (187 checks) |
| Adapters: scripted, cassette, Anthropic, OpenAI (Responses), Gemini (generateContent), OpenAI-compatible (Chat Completions: OpenRouter, Ollama, vLLM, LM Studio, Groq, Together, DeepSeek) | TS (all; OpenAI, Gemini and OpenAI-compatible are offline unit-tested against mocked transports and cassettes, **not yet live-verified**), Python (scripted, Anthropic), Rust (scripted). One `adapterFor(modelRef)` registry behind both CLIs and `doctor` |
| Coding Agent | TS: intake, bootstrap, spec-first, localize, implement + gates + guards, lens review, bug-first commits |
| Bug Triage | TS: fingerprint, enrichment, dedupe, repro capsule, on-demand observability, root cause, grounding gate, policy, actions; local tracker, or GitHub Issues in host mode (`github.repo`) |
| Deep Research | TS: tiers, plan, waves + gap analysis, verbatim-quote claim graph, citation and number gates, report; a source corpus or live web search (Brave, Tavily, Exa, SearXNG behind an SSRF guard; offline-tested, **not yet live-verified**) |
| Multi-Agent | TS: task DAG as an orchestrate plan, worktree per task, git-derived results, merge queue, supervisor retry/drop as replans, acceptance |
| Harness kernel (`kernel`) | TS: `defineHarness`, `HarnessSession`, embedded and service drivers, kernel library of phases and guards; skills, memory, context and tool routing wired into every run (ADR-016) |
| Platform packages | TS, each with tests and a registry item: `storage` (blob store), `tools` (`defineTool`, `ToolRouter` with deferred loading and `tool_search`, capability providers, output offload + `artifact_read`), `context` (`ContextEngine` processors), `memory` (notes, playbooks, episodic FTS5/BM25, write gate, frozen/off modes, consolidation, human review), `orchestrate` (plan validation, durable executor, replanning, `renderPlan`), `skills` (loader, linter, host compiler), `verify` (shared gates) |
| Host mode (`serve`, `hosts`) | MCP server (stdio and Streamable HTTP; `hk_open` … `hk_finish`) serving coding, triage, research and multi; `hook pre-tool` guard; `init --agent` for Claude Code, Codex, Cursor, Copilot, Antigravity and Devin (merge-safe, `--remove`). Unit- and integration-tested; host smoke tests against the real agents are not run yet |
| Skill packs (`skills/`) | 24 skills (coding, triage, research, multi, shared), each with evals and ablation sections; linted by `harnesskit skills lint`; every gate id they name is recorded by its harness or listed as pending. Skill evals have not been run against live models |
| Container sandbox | Implemented, not yet exercised in CI (needs a Docker daemon); selected by `harnesskit.json` `"environment": "docker"` / `"devcontainer"` (your image; never built by HarnessKit) |
| Environment detection | TS: probe + fingerprint (`env_hash`) in every run's `env.json` and every repro capsule, drift by severity, `env show` / `env diff`, `repro run` verdicts with `--at-recorded` (ADR-015) |
| Live model runs | Adapter mapping unit-tested for every provider; live smoke tests exist (`HARNESSKIT_LIVE=1`) but have not been run; no recorded live cassettes yet |
| Product CLI (`cli/`) | init (+ `--agent`), add, list/search/view, diff, skills lint, run with live progress, runs ls/show (+ `--plan`)/resume/replay, memory review/approve/reject/consolidate, serve, hook, repro run, env show/diff, eval, conformance, doctor, `help --json`. Runs from a checkout; not on npm yet |
| Registry (`registry/`) | 28 TypeScript items (every platform package, the adapters, the four harnesses with their recipes) with validated manifests (closure, cycles); served from a local checkout or any path/URL you pass |
| Evals (`evals/`) | TS runner; L2 component evals with measured numbers; L3 suites coding-tasks, triage-labelled, research-qa, orchestration-projects with oracle/null sanity runs. Live-model scores are pending (see `evals/results/latest.json`) |
| Site verification (`site/harness/`) | build, links, claims, docs-vs-reality, a11y, responsive, console, meta |

**Not built yet** (designed in `docs/design/`): harness ports to Python and Rust, and the platform packages outside TypeScript; OpenAI / Gemini / OpenAI-compatible adapters in Python and Rust; Azure, Vertex and Bedrock adapters; elite-profile machinery in the recipes (orchestrate has fan-out/select nodes, but no recipe uses them yet; fork/backtrack; model lead-judgment); queue executor, leases, timers and approval signals; checkpoints; the memory blackboard for multi-agent runs and vector recall (memory has notes, playbooks and a lexical episodic index); HTTP recording proxy; live-model eval results, public-benchmark results, the LLM judge (including claim-support entailment for research) and the L4 model matrix (the eval runner still accepts only `anthropic:` models); skill evals against live models; smoke tests of host mode inside each real host; GitHub Issues for `harnesskit run triage` (host mode has it); npm publishing and a hosted registry.

**Dropped by design** (ADR-015): the EnvSpec / env.lock builder, image builder and package mirror. HarnessKit detects environments; it does not manage them.
