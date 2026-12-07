# 07 — Repository & Distribution

Status: **Draft** · Owns: monorepo layout, codegen, registry, CLI, CI, release

---

## 1. Monorepo layout

```
harnesskit/
├── spec/                       # 01 — source of truth (JSON Schema + protocol docs)
├── conformance/                # 06 L1 — shared cases, cassettes, golden trajectories
├── evals/                      # 06 — suites, graders, matrix files
├── registry/                   # item manifests (one per primitive / harness / adapter)
│   ├── primitives/<category>/<name>/item.json
│   ├── harnesses/<name>/item.json
│   └── adapters/<provider>/item.json
├── ts/
│   ├── packages/core/          # @harnesskit/core: generated types, JCS, trajectory IO, protocol server
│   └── registry/               # copyable sources: runtime/, adapters/, primitives/, harnesses/
├── python/
│   ├── core/                   # harnesskit-core (PyPI): pydantic models, JCS, trajectory IO, protocol server
│   └── registry/
├── rust/
│   ├── crates/harnesskit-core/ # crates.io: serde types, JCS, trajectory IO, protocol server
│   └── registry/
├── cli/                        # TypeScript: the `harnesskit` CLI (ADR-013; was Rust per ADR-009)
├── capabilities/               # provider capability + pricing tables (dated)
├── site/                       # the landing page (current Next.js app)
└── docs/design/                # these documents
```

## 2. Code generation from the spec

| Language | Generator | Output |
|---|---|---|
| TypeScript | `json-schema-to-typescript` + generated zod validators | `ts/packages/core/src/generated/` |
| Python | `datamodel-code-generator` → pydantic v2 | `python/core/harnesskit_core/generated/` |
| Rust | `typify` → serde structs/enums | `rust/crates/harnesskit-core/src/generated/` |

- `make spec` regenerates all three; CI fails if generated code is out of date.
- Hand-written code never redefines spec types. Discriminated unions (`Part`, events) must round-trip identically. This is covered by conformance case `spec-roundtrip`, which serialises every example in `spec/examples/` through each language and compares canonical bytes.

## 3. Registry items

```json
{
  "id": "context/segment-reset",
  "kind": "primitive",
  "version": "0.1.0",
  "spec": "harnesskit/0.1",
  "summary": "Start a new context segment with a structured summary at a threshold.",
  "requires": [],
  "prefers": ["server_compaction"],
  "depends_on": ["runtime", "context/token-budget"],
  "languages": {
    "ts": { "files": ["context/segment-reset.ts", "context/prompts/summary.md"], "deps": {} },
    "py": { "files": ["context/segment_reset.py", "context/prompts/summary.md"], "deps": {} },
    "rs": { "files": ["context/segment_reset.rs", "context/prompts/summary.md"], "deps": { "tiktoken-rs": "*" } }
  },
  "evals": ["component:context-retention"],
  "docs": "README.md"
}
```

- Prompt files are shared across languages: one `.md` file, copied into each language's tree.
- Third-party dependencies are listed per language and installed by the CLI with the user's package manager.
- Items carry a `content_hash` per file at publish time, which powers `harnesskit diff`.

## 4. CLI

> **Superseded in part by ADR-013 (00-overview §6):** the CLI is TypeScript (`cli/`, npm package `harnesskit`), not Rust. The implemented surface, the `harnesskit.json` config, the registry format (`registry/registry.json`, `registry/items/<name>.json`, built `registry/r/`) and exit codes are documented in `cli/README.md`; `harnesskit help --json` is the machine-readable reference. The Rust-binary distribution below remains a possible later packaging. `update`, `benchmark`, `replay <trajectory>` and `harness.lock` are not built; `runs replay`, `eval` (passthrough to the evals CLI) and `diff` against the current registry cover part of that ground.

Written in Rust, distributed as prebuilt binaries via npm (`npx harnesskit`), PyPI (`pipx run harnesskit` / `uvx harnesskit`) and crates.io (`cargo install harnesskit`).

| Command | Does |
|---|---|
| `harnesskit init [--lang ts|py|rs]` | Detects or asks for the language, installs core, copies `runtime/` and one adapter, writes `harness.config` |
| `harnesskit add <item>…` | Resolves `depends_on`, copies sources, installs language deps, records versions in `harness.lock` |
| `harnesskit list [--kind]` | Lists registry items with capability requirements |
| `harnesskit diff <item>` | Shows upstream changes vs. the user's local edits (three-way, using `content_hash`) |
| `harnesskit update <item>` | Applies upstream changes as a patch; conflicts are left for the user |
| `harnesskit run <harness> --task …` | Runs a harness locally through the protocol |
| `harnesskit benchmark [--suite] [--all]` | Runs eval suites (06) with cost caps |
| `harnesskit conformance` | Runs L1 against the local implementation (for contributors and forks) |
| `harnesskit replay <trajectory>` | Replays a run from its cassette; `--resume` continues from the last checkpoint |

`harness.lock` records item ID, version, per-file content hashes and spec version, so updates and diffs are exact.

## 5. Continuous integration

| Trigger | Jobs |
|---|---|
| Every PR | Lint + unit tests per language · `make spec` freshness · **L1 conformance across TS / Python / Rust** · L2 component evals (cassettes) · registry manifest validation |
| Nightly | L2 live component evals (small budget) · cassette freshness check (re-record a sample; flag provider drift) |
| Release candidate | L3 suites on reference models · cross-language parity check · cost report |
| Release | L4 matrix (budget approved in advance) · publish results + trajectories · site export |

Live-model jobs run only on protected branches with scoped API keys and hard cost caps.

## 6. Contribution workflow for a new primitive

1. **Design note** (short RFC in `docs/rfcs/`): interface, behaviour, trade-offs, failure modes, eval plan.
2. **Spec changes**, if any: schema + examples, reviewed first.
3. **Conformance case** with cassette and golden trajectory.
4. **Three implementations** (TS, Python, Rust) passing the case. A primitive can't merge in fewer languages unless marked `experimental` for one release.
5. **Component eval** and README.
6. Registry manifest + docs page.

## 7. Versioning and release

- Spec: `harnesskit/MAJOR.MINOR` (01 §8). Core packages version with the spec.
- Registry items use independent semver. A breaking change to an item requires a migration note shown by `harnesskit diff`.
- All three core packages release together from one tag; registry items publish from `main` after CI.
- Changelog generated per item; site "Changelog" link points to the aggregated feed.

## 8. Build order

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 — Foundation** | `spec/` v0.1, codegen, core in 3 languages, runtime, Anthropic adapter, cassette adapter, protocol server, 8 conformance cases | L1 green in TS, Python and Rust from shared cassettes |
| **M1 — First harness** | Coding Agent (single-session + long mode), its primitives, `coding-tasks` suite, runner MVP | L3 numbers for `coding-tasks` on one model; first real Benchmarks entry on the site |
| **M2 — Model-agnostic proof** | OpenAI adapter, OpenAI-compatible adapter, capability fallbacks, L4 matrix MVP | Same harness, same suite, ≥ 2 providers, published with CIs |
| **M3 — CLI + registry** | `init/add/diff/update/benchmark`, `harness.lock`, distribution via npm/PyPI/crates.io | A user can install the Coding Agent in each language from scratch |
| **M4 — Remaining harnesses** | Bug Triage, Deep Research, Multi-Agent; their suites; Google adapter | All four harnesses with published L3 results |
