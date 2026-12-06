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
| `site/` | Landing page (Next.js) |

## Development

```bash
make test          # all languages
make conformance   # cross-language conformance
```

## Running an agent (TypeScript reference)

Requires Node 22.18+, git, and `ANTHROPIC_API_KEY` for live runs.

```bash
cd ts && pnpm install
node src/cli.ts run coding --repo ../path/to/repo --task "add(2, 3) returns -1; fix it"
node src/cli.ts run triage --repo <repo> --issue issue.json --tracker tracker.json [--observability obs.json]
node src/cli.ts run research --question "..." --sources corpus.json
node src/cli.ts run multi --repo <repo> --goal "..."
```

Defaults: `anthropic:claude-opus-5-5` main, `anthropic:claude-sonnet-5-5` reviewer, `anthropic:claude-haiku-5-5` worker. Server-side refusal fallbacks are on. Add `--cassette run.cassette --cassette-mode record` to record model I/O and `replay` to re-run offline. Re-running with the same `--run-id` resumes a crashed run from its journal.

## Status

| Area | State |
|---|---|
| Spec (`harnesskit/0.1`), canonical JSON, test vectors | Done |
| Durable journal + positional replay, side-effect classes, reconcile, unknown-outcome suspension | Done in TS, Python, Rust |
| Runtime loop, tools, budgets, hooks | Done in TS, Python, Rust |
| Conformance: golden trajectories, crash at every position, cross-language resume | Done (165 checks) |
| Adapters: scripted, cassette, Anthropic | TS (all), Python (scripted, Anthropic), Rust (scripted) |
| Coding Agent | TS: intake, bootstrap, spec-first, localize, implement + gates + guards, lens review, bug-first commits |
| Bug Triage | TS: fingerprint, enrichment, dedupe, repro capsule, on-demand observability, root cause, grounding gate, policy, actions |
| Deep Research | TS: tiers, plan, waves + gap analysis, verbatim-quote claim graph, citation gate, report |
| Multi-Agent | TS: DAG, worktree per task, git-derived results, merge queue, supervisor retry/drop, acceptance |
| Container sandbox | Implemented, not yet exercised in CI (needs a Docker daemon) |
| Live model runs | Adapter mapping unit-tested; no recorded live cassettes yet |

**Not built yet** (designed in `docs/design/`): harness ports to Python and Rust; OpenAI / Google / OpenAI-compatible adapters; elite-profile machinery (parallel candidates + selection, fork/backtrack, model lead-judgment); queue executor, leases, timers and approval signals; checkpoints; memory layer (M2–M5 write path, snapshots); EnvSpec / env.lock builder and HTTP recording proxy; `harnesskit repro run`; eval runner and suites (L2–L4); registry and `npx harnesskit add`; live web search for research.
