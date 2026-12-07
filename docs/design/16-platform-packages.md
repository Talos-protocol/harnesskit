# 16 — Platform packages: contracts between the shared parts

Status: **Accepted, being built (Wave B)** · Owner: platform · Depends on: 12 (durable), 14 (agent-agnostic), 15 (kernel)

HarnessKit is one shared platform plus thin recipes. A recipe is a **skill pack + a phase graph + its domain gates**. Everything generic lives in a platform package. This doc fixes the interfaces between packages so they can be built in parallel and merged without guessing.

## 1. Layout (packages are directories for now)

Packages live under `ts/src/<package>/` with a public `index.ts`. **Across packages, import only from `../<package>/index.ts`.** Splitting into npm workspaces (`@harnesskit/<package>`) later is a mechanical move.

| Package | Directory | Owns |
|---|---|---|
| kernel | `ts/src/kernel/` | `defineHarness`, `HarnessSession`, drivers; **`kernel/library/`**: reusable phases and guards |
| durable | `ts/src/durable/` | Journal (JSONL, fsync, torn-line truncation), positional replay, activities, effect classes, reconcile |
| storage | `ts/src/storage/` | Content-addressed blob store (`.harness/blobs/sha256/<2>/<62>`) |
| verify | `ts/src/verify/` | Shared gates: tests pass, repro red/green, diff scoped, protected unchanged, grounded numbers, quote check, citations |
| tools | `ts/src/tools/` | `defineTool`, tool packs, `ToolRouter` (phase scoping, deferred loading, `tool_search`), capability providers, output offload + `artifact_read` |
| context | `ts/src/context/` | `ContextEngine`: processor pipeline that compiles each model call's messages |
| memory | `ts/src/memory/` | Project notes, procedural playbooks, episodic index; journaled reads; write gate; frozen mode |
| orchestrate | `ts/src/orchestrate/` | Plan DAGs: schema, validator, durable executor, replanning, map and fan-out/select nodes, rendering |
| skills | `ts/src/skills/` | Skill loader (Agent Skills spec), phase binding, linter, compiler to host formats |
| serve | `ts/src/serve/` | MCP server (stdio, streamable HTTP), hook evaluation, harness registry |
| hosts | `ts/src/hosts/` | Host detection and `init --agent` writers (doc 14 §4–5) |
| recipes | `ts/src/recipes/<name>/` | coding, triage, research, multi. `ts/src/harnesses/<name>/` become re-export shims |
| skill packs (content) | `skills/<harness>/<skill>/`, `skills/shared/<skill>/` | Source of truth for skills; compiled into hosts by `skills` |

## 2. Rules for every package

- **Names.** Tool names are what goes on the wire, so they are `namespace_resource_action` in lower snake case: Anthropic and OpenAI accept only `[a-zA-Z0-9_-]`. Gate, guard and capability ids are internal and stay dotted (`repro.red`, `web.search`).

- **Test first.** Write the failing test in `ts/test/<package>-*.test.ts`, then the code. Node's built-in `node:test`.
- **Node type stripping:** no `enum`, no constructor parameter properties, `.ts` import extensions, `import type` for types.
- **Determinism:** anything that reads outside state during a run (memory search, clock, network) goes through `DurableContext.activity` when a context is supplied. Pure computations (BM25 over a static catalog, DAG validation) need not.
- **No new runtime dependencies** except `@modelcontextprotocol/sdk` (serve). SQLite comes from built-in `node:sqlite`.
- **Secrets never enter prompts, journals, memory or the sandbox env**; run anything that reaches a model or disk through `runtime/redact.ts`.

## 3. Contracts

### 3.1 Skills (content format)

```
skills/<harness>/<skill-name>/
  SKILL.md            # frontmatter + body, body ≤ 150 lines
  references/*.md     # loaded on demand, reached by a pointer in the body
  scripts/*           # deterministic helpers
  evals/cases.jsonl   # {"id","kind":"golden"|"real"|"judged","prompt","expect":{...}}
  evals/ablation.json # {"sections":[heading,...],"models":["tier-a","tier-b"]}
```

Frontmatter (Agent Skills spec plus our `metadata` block; hosts that do not know it ignore it):

```yaml
---
name: triage-reproduce                 # kebab-case, equals the directory name
description: >-                        # ≤ 1024 chars; front-load the trigger
  Reproduce a reported bug as a red test before any fix. Use when triaging an issue, ...
metadata:
  harnesskit:
    harness: triage                    # or "shared"
    phase: reproduce                   # kernel phase id this skill drives (omit for shared)
    gates: [repro.red, repro.symptom-match]
    guards: [no-source-edits]
    tools: [shell_run, repro_run, code_view]
    version: 0.1.0
---
```

The body follows doc 14 §3.5 and the writing rules in `skills/shared/writing-for-agents`: numbered steps, each ending in a **checkable completion criterion**, leading words, positive phrasing, references behind pointers. In host mode a skill always says which `hk_*` MCP tool to call for the step that a gate checks.

### 3.2 Skills runtime (`skills`)

```ts
loadSkillPack(dir): SkillPack                     // parses every skills/<h>/<s>/SKILL.md
pack.skills: Skill[]; pack.forPhase(harness, phase): Skill[]; pack.index(): { name, description }[]
Skill { name, description, body, dir, metadata: HarnessKitSkillMeta | undefined, reference(name): string }
lintSkill(skill): LintIssue[]                    // { rule, severity: "error"|"warn", message, line? }
compileForHost(pack, host: HostId, outRoot): string[]   // returns written paths
type HostId = "claude-code" | "agents" | "cursor" | "copilot" | "devin"
```

`agents` writes `.agents/skills/` (Codex, Antigravity, Gemini CLI, Grok, Copilot, Devin); `claude-code` writes `.claude/skills/` (doc 14 §4.3: two copies cover every target).

### 3.3 Tools (`tools`)

```ts
defineTool<I>({
  name: "repro_run",                       // namespace_resource_action: wire-safe, no dots
  description, input: JsonSchema,
  examples?: I[],                          // 1–5, rendered into the spec
  effect: Effect,                          // pure | sandbox | idempotent_external | external
  responseFormat?: boolean,                // adds response_format: "concise" | "detailed"
  run(input, ctx): Promise<ToolOutput>, reconcile?(key)
}): Tool                                   // the existing runtime/tool.ts Tool
new ToolRouter(tools, { deferAbove?: { tools: 10, schemaTokens: 10_000 } })
router.forPhase(allow: string[] /* globs on names */): { loaded: Tool[]; deferred: Tool[]; search?: Tool }
capabilities: registerProvider(capability, provider, { costUsd?, priority? }); resolve(capability, policy)
offloadOutput(output, blobs, { maxChars }): ToolOutput   // head + tail + "handle: sha256:…"
artifactReadTool(blobs): Tool                            // artifact_read(handle, offset, length)
```

### 3.4 Blob store (`storage`)

```ts
new BlobStore(root /* .harness/blobs */)
put(data: string | Uint8Array): string /* "sha256:<hex>" */; get(ref): Uint8Array | undefined; has(ref): boolean
```

### 3.5 Context (`context`)

```ts
new ContextEngine({ processors?: Processor[], budgetTokens, countTokens? })
engine.compile(input: ContextInput): { system: string; messages: Message[]; accounting: TierAccounting[] }
ContextInput { pinned: string; skillIndex: string; phaseSkill?: string; caseSummary?: string;
               memory?: MemoryItem[]; history: Message[]; blobs?: BlobStore;
               summarize?: (msgs: Message[]) => Promise<string> /* caller journals it */ }
```

Default processors, in order: `pin`, `phase`, `recall`, `offload`, `clear`, `compact`, `account`. The prefix (`pinned` + `skillIndex`) stays byte-stable across calls for prompt caching.

### 3.6 Memory (`memory`)

```ts
openMemory({ root, harness, mode: "live" | "frozen" | "off", ctx?: DurableContext }): Memory
memory.project: { index(): string /* ≤ 200 lines */; read(id); search(q, k); propose(note, provenance) }
memory.procedural: { top(phase, k): Bullet[]; propose(delta: BulletDelta, provenance) }  // ACE-style deltas
memory.episodic: { record(episode); search(q, k): Episode[] }        // node:sqlite FTS5
memory.consolidate(): ConsolidationReport                             // offline; promotes or drops proposals
memory.tools(): Tool[]                                                // memory_search, memory_note
Provenance { run_id, source: "agent" | "human" | "consolidation", evidence: string[], ts, untrusted?: boolean }
```

Storage: project notes `.harnesskit/memory/notes/*.md` (committed), playbooks `.harnesskit/memory/playbooks/<harness>.jsonl`, proposals `.harnesskit/memory/proposals/`, episodic index `.harness/memory.db`. Notes may carry `anchors: [{ path, sha256 }]`; a note whose anchor changed is **stale** and is returned flagged. With `ctx`, every read is an activity whose result is journaled. `frozen` serves a snapshot and rejects writes; `off` returns nothing.

### 3.7 Orchestration (`orchestrate`)

```ts
Plan { id; goal; nodes: PlanNode[] }
PlanNode { id; kind: "task" | "map" | "fanout_select" | "join"; step: string /* catalog id */;
           inputs: Record<string, string /* "<nodeId>.<output>" | "$input.<name>" */>;
           owns?: string[] /* globs */; role?: "main" | "worker" | "reviewer";
           budget?: { maxSteps?: number; maxCostUsd?: number; deadlineMs?: number };
           k?: number /* fanout_select */; over?: string /* map: "<nodeId>.<listOutput>" */ }
StepCatalog: Record<string, { inputs: string[]; outputs: string[]; description: string }>
validatePlan(plan, catalog): PlanProblem[]                 // returns every problem, never stops at the first
executePlan(plan, { ctx, catalog, runNode, concurrency, replan?, fallback?, onEvent? }): Promise<PlanResult>
renderPlan(plan, state?): string                           // terminal view; planToJson for viewers
```

`runNode(node, inputs, signal)` is injected (a child session, a phase entry, or a script). Each node completion is a durable activity. A failed node triggers `replan` for the **unfinished** subgraph only; the new subgraph is validated again; two invalid replans fall back to `fallback`.

### 3.8 Verify (`verify`)

```ts
gates.testsPass({ cmd, cwd? }): Gate;  gates.reproRed({ ... }): Gate;  gates.diffScoped(globs): Gate
gates.protectedUnchanged(globs): Gate; gates.groundedNumbers(...): Gate; gates.quoteCheck(...): Gate
```

Gates are kernel `Gate` values (`{ id, check(s, payload) }`). Recipes compose them; ids are the names skills list in `metadata.harnesskit.gates`.

### 3.9 Serve and hosts

MCP tools: `hk_open(harness, input, run_id?)`, `hk_status(run_id)`, `hk_call_tool(run_id, tool, args, request_id)`, `hk_submit(run_id, payload, request_id)`, `hk_verify(run_id)`, `hk_finish(run_id, request_id)`. `hk_open` writes `.harness/active.json` so `harnesskit hook pre-tool` can find the run and evaluate its guards on host tool calls (doc 14 §3.4). Harnesses are looked up in `serve/harnesses.ts` (name → `Harness`).

## 4. Integration

Each package exports a clean API and does **not** modify another package's directory. Cross-package wiring (kernel fields `skills`, `memory`, `tools` router, context engine in the embedded driver, multi on `orchestrate`, serve's harness registry, registry items, site and README) happens in the integration wave after the packages merge.
