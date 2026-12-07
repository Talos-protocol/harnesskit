# HarnessKit

Open-source infrastructure for building reliable AI agent harnesses: composable, source-owned components, complete harness architectures and reproducible benchmarks, in **TypeScript, Python and Rust**.

> Status: early development. Foundation in all three languages; four agents in the TypeScript reference. Not ready for production use. See [Status](#status).

## Layout

| Path | Contents |
|---|---|
| `docs/design/` | Architecture design docs (start at `00-overview.md`) |
| `spec/` | Language-neutral spec: JSON Schemas, canonical JSON rules, test vectors |
| `conformance/` | Shared cases every language implementation must pass byte-for-byte |
| `ts/` | TypeScript reference implementation |
| `python/` | Python implementation |
| `rust/` | Rust implementation |
| `cli/` | `harnesskit` product CLI (init, add, diff, run, runs, repro, eval, doctor) |
| `registry/` | Component registry: item manifests and schemas, built from `ts/src` |
| `evals/` | Eval suites (L3), component-eval results and `results/latest.json` |
| `capabilities/` | Provider model ids and pricing used for cost accounting |
| `site/` | Website (Next.js) and its verification harness (`site/harness/`) |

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
harnesskit eval run coding-tasks --sanity oracle
harnesskit doctor
```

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
| Bug Triage | TS: fingerprint, enrichment, dedupe, repro capsule, on-demand observability, root cause, grounding gate, policy, actions |
| Deep Research | TS: tiers, plan, waves + gap analysis, verbatim-quote claim graph, citation gate, report |
| Multi-Agent | TS: DAG, worktree per task, git-derived results, merge queue, supervisor retry/drop, acceptance |
| Container sandbox | Implemented, not yet exercised in CI (needs a Docker daemon); selected by `harnesskit.json` `"environment": "docker"` / `"devcontainer"` (your image; never built by HarnessKit) |
| Environment detection | TS: probe + fingerprint (`env_hash`) in every run's `env.json` and every repro capsule, drift by severity, `env show` / `env diff`, `repro run` verdicts with `--at-recorded` (ADR-015) |
| Live model runs | Adapter mapping unit-tested for every provider; live smoke tests exist (`HARNESSKIT_LIVE=1`) but have not been run; no recorded live cassettes yet |
| Product CLI (`cli/`) | init, add, list/search/view, diff, run with live progress, runs ls/show/resume/replay, repro run, env show/diff, eval, conformance, doctor, `help --json`. Runs from a checkout; not on npm yet |
| Registry (`registry/`) | 18 TypeScript items with validated manifests (closure, cycles); served from a local checkout or any path/URL you pass |
| Evals (`evals/`) | TS runner; L2 component evals with measured numbers; L3 suites coding-tasks, triage-labelled, research-qa, orchestration-projects with oracle/null sanity runs. Live-model scores are pending (see `evals/results/latest.json`) |
| Site verification (`site/harness/`) | build, links, claims, docs-vs-reality, a11y, responsive, console, meta |

**Not built yet** (designed in `docs/design/`): harness ports to Python and Rust; OpenAI / Gemini / OpenAI-compatible adapters in Python and Rust; Azure, Vertex and Bedrock adapters; elite-profile machinery (parallel candidates + selection, fork/backtrack, model lead-judgment); queue executor, leases, timers and approval signals; checkpoints; memory layer (M2–M5 write path, snapshots); HTTP recording proxy; live-model eval results, public-benchmark results, the LLM judge (including claim-support entailment for research) and the L4 model matrix (the eval runner still accepts only `anthropic:` models); the MCP server, host-driven mode and `harnesskit init --agent` (ADR-014); npm publishing and a hosted registry; live web search for research.

**Dropped by design** (ADR-015): the EnvSpec / env.lock builder, image builder and package mirror. HarnessKit detects environments; it does not manage them.
