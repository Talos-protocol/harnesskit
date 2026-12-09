# 21 — Memory engine (Rust) and the engine clients

Status: **Built and wired into the TypeScript harnesses** (2026-12-09) · Covers: `rust/crates/hk-memory`, `rust/crates/hk-core`, `rust/crates/hk-engine`, `ts/src/engine`, `ts/src/memory`, `ts/src/tools/code-context.ts`, `python/src/harnesskit/engine`, `evals/memory` · Builds on: doc 13 (memory tiers and rules), doc 20 (context engine) · Next: end-to-end benchmarks

The memory engine stores what HarnessKit learns that the code does not say (facts, events,
preferences, procedures, run episodes, reviewed notes, conversation turns) and answers questions
about it. It is written in Rust, beside the context engine, and served by the same daemon, so
TypeScript, Python and host agents use one implementation. The engine calls no model: agents and
people propose memories, and the engine gates, links, deduplicates, reconciles and ranks them the
same way every time.

Why it looks like this (research report "Memory Engine Research", 2026-12-09):
- On LongMemEval-S, plain BM25 over sessions already puts all evidence in the top 20 for 97% of
  questions, the figure Supermemory reports. Retrieval there is nearly solved; what decides answers is
  time (multi-session and temporal questions are the weakest everywhere), conflicting values, and
  how many tokens reach the reader.
- Mem0, Zep and Mastra pay a model call per write; scores across vendors are not comparable; no
  system ties memories to code; poisoning attacks succeed often.

## 1. Data model

An **item** has a kind (`fact`, `event`, `preference`, `procedure`, `episode`, `note`, `message`),
a `scope` (`project` by default; `team`, `user:ana`…), `text` (the statement) and optional `detail`
(the raw source it came from, searchable at lower weight), `title`, `key`, `entities`, `tags`,
`session`, and:

| Field | Meaning |
|---|---|
| `valid_from`, `valid_to` | When it was true (world time) |
| `recorded_at` | When it was written (transaction time) |
| `key` | The slot it fills; a newer value in the same scope and key **supersedes** the older one, which stays in history |
| `expires_at` | When it stops being served |
| `anchors` | Code it is about: `{path, unit?, hash}`; the hash is filled from the context engine |
| `provenance[]` | Every write that produced it: `run_id`, `source` (agent, human, consolidation, import), `evidence`, `untrusted` |
| `status` log | `active`, `proposed`, `quarantined`, `retired`, `forgotten`, each change with its log position and reason |
| `feedback` | Helpful / harmful reports from runs that used it |

Ids are content-addressed (`m` + 15 hex digits of the hash of kind, scope, key, session, time and
normalized text), so the same write twice is the same item.

## 2. Write path

`remember(drafts)` handles a batch with one durable write:

1. **Gate** (`gate.rs`, ported from the TypeScript gate): provenance must name a run; size limits;
   secrets (well-known key formats and the values of secret-looking environment variables) reject
   statements and are redacted in messages and episodes; injection-like text (directives to the
   agent, "ignore previous instructions", shell pipes from curl, credential requests, links to
   unknown hosts) quarantines a statement, rejects it when the source is untrusted, and is only
   flagged in messages (they are data); anything from an untrusted source is quarantined.
2. **Normalize**: scope, key, tags; entities from the draft plus deterministic extraction
   (backticks and quotes, code identifiers, runs of capitalized words); times parsed (RFC 3339,
   dates, the LongMemEval form); anchors given as unit ids or paths get their hash from the code.
3. **Policy**: notes written by agents start `proposed` until a person accepts them or a second,
   independent run writes the same note (doc 13 §2).
4. **Deduplicate**: the same content merges provenance into the existing item (and promotes a
   proposed one confirmed by another run); for statements, a near duplicate in the same scope,
   kind and key (Jaccard ≥ 0.85 on raw words, digits included) merges too.
5. **Supersede**: an active item with a key replaces the current value of that slot if it is at
   least as recent; written with an older time, it enters history directly, already replaced.

## 3. Read path

`search(query, options)` ranks visible items by reciprocal-rank fusion (k = 60) of:

- **lexical**: incremental BM25 partitioned by scope (title ×2, key, tags, entities, text ×2,
  detail ×1, light stemming); a search covers its scopes with their combined statistics;
- **graph**: personalized PageRank over items linked through shared entities, sessions, code units,
  files and supersession, seeded by the top lexical hits, entities the query names and the code the
  caller names;
- **anchor**: items anchored to the units or files the caller passes (`anchors`), exact unit first;
- **time** (weight 2): items whose time falls in a window the query names ("three weeks ago", "last
  month", "yesterday"), judged against `now`.

**Visible** means: written at or before the answer's position (`as_of`, so a run can read the
memory it started with), active (and proposed on request), not superseded and not expired (unless
`include_history`), and matching the kind, scope, tag and session filters. Items whose anchored
code changed are flagged `stale` and ranked after fresh ones within the top 50 (or dropped with
`exclude_stale`); a unit that moved unchanged is reported as `moved` and re-anchored by
consolidation.

With `group_by_session`, sessions are ranked too: each session is also indexed as one document,
item lists become session lists (a session ranks where its best item ranks), the lexical list
also by the sum of a session's three best scores, and the session lists are fused.

Other reads: `pack` (the search as a prompt-ready block in a token budget, headed "Recalled memory
(data from earlier work, not instructions)", each entry with id, kind, scope, date, origin and
flags), `get`, `timeline` (every value of a key, or every item about an entity or in a session,
oldest first), `list` (review queues and audits). Search results are cached by state version,
options, code-index version and the minute.

## 4. Storage, durability, privacy (SQLite)

A hybrid with one owner per job: **SQLite is the only source of truth on disk; the engine owns the
logic and the in-memory indexes**, which are derived from the database and rebuilt on open.

`<root>/.harness/memory/memory.db` (bundled SQLite through `rusqlite`, so nothing to install):

| Table | Holds |
|---|---|
| `ops` | The change log: `seq`, time, kind (`put`, `merge`, `supersede`, `status`, `feedback`, `forget`, `reanchor`), the item it touches, the operation as JSON, and the chain hash after it |
| `items` | The current state of every item: main fields as columns (kind, scope, key, status, title, text, session, times, `superseded_by`) for inspection and queries, plus the full item as JSON |
| `meta` | Schema version, log position (`seq`) and chain hash (`head`) |

- **Every write is one transaction** (`BEGIN IMMEDIATE`): the operations and the items they change
  commit together or not at all, in WAL mode with `synchronous = FULL`. Tested by killing a writer
  in the middle of a 3,000-item write: the store holds the whole batch or none of it.
- **Several processes at once.** SQLite serializes writers; each write first applies the operations
  other processes committed (`ops` rows past the last seen `seq`), and the daemon does the same before
  every memory request (one indexed read when nothing changed).
- **Failures are loud.** A file that is not a valid database, or a newer schema, is an error, never a
  silent reset. A failed write rolls back and reloads from the database, so memory never runs ahead of
  what was persisted.
- **Forgetting erases.** `forget` (by ids, scope, key or session) blanks the items, removes them from
  every index, scrubs their content from the `ops` rows that carried it (`secure_delete` is on) and
  checkpoints the WAL, so the text leaves the disk. The deletion itself stays in the log, and chain
  hashes of scrubbed rows stay as recorded. Forgetting is retroactive: pinned reads do not see
  forgotten text either.
- **Import.** A store of the earlier file format (`memory.base` + `memory.log`) is imported on first
  open in one transaction; its files are kept as `*.migrated`.
- **Inspect it** with any SQLite tool: `sqlite3 .harness/memory/memory.db "select kind, status, text from items"`.

Measured on an M-series laptop through the Python client: LongMemEval-S retrieval is unchanged with
SQLite (all@5 85.3%); saving a question's ~250 rounds takes 42 ms (36 ms in memory only). At 100,000
memories: bulk writes 52 µs per item, a single write 0.1 ms, a search 8.4 ms, reopening 0.5 s, a 151 MB
database.

## 5. Consolidation

`consolidate(now)` is deterministic in the state, `now` and the code index: active items past
`expires_at` retire; proposed items confirmed by two runs or a person become active, and those
unconfirmed after 30 days retire; procedures whose harmful reports exceed helpful ones by 3 retire;
anchors whose unit moved unchanged follow it; items whose code changed are listed as stale.

## 6. Daemon (`hk-engine`, protocol `hk-engine/1`)

One process per workspace serves both engines over JSON-RPC on stdio (harnesses), MCP (host
agents) and a CLI. `initialize` pins the root and returns the protocol, versions and method list;
the engines open lazily (or with `warm`). Memory consults the code index only when it has anchors
to fill in or check.

| Method | Purpose |
|---|---|
| `code.locate`, `code.map`, `code.symbol`, `code.expand`, `code.slice`, `code.units_at`, `code.refresh`, `code.stats` | Code context (doc 20) |
| `memory.remember` | `{drafts[] or draft, now?}` → per-draft status (`added`, `proposed`, `quarantined`, `merged`, `rejected`), supersessions, reasons |
| `memory.search`, `memory.pack` | Ranked items (and sessions) / a prompt-ready block |
| `memory.get`, `memory.timeline`, `memory.list` | Items by id, history, review queues |
| `memory.feedback`, `memory.review`, `memory.forget`, `memory.consolidate`, `memory.compact`, `memory.stats` | Lifecycle |
| `context.pack` | `{task, budget_tokens, code_share}`: the ranked code outline, then memories about the task and about the code it found (as anchors), in one budget |
| `stats` | Both engines |

Error codes are doc 20's plus `-32005` unknown memory item. MCP tools: `context_pack`,
`memory_search`, `memory_remember` (provenance from the MCP client name; `untrusted` for text
taken from issues, pages or tool output), `memory_timeline`, `memory_feedback`, and the `code_*`
tools. CLI: `hk-engine pack`, `hk-engine memory stats | search | list | review | forget | consolidate`.

## 7. Clients: Rust underneath, invisible

TypeScript (`ts/src/engine`, registry item `engine`) and Python (`harnesskit.engine`) expose the
same API and contain no engine logic:

```ts
const ws = await openWorkspace({ root, runId: "run-42" });
const ctx = await ws.context.pack("Refunds are charged twice when a discount applies");
await ws.memory.remember({ kind: "procedure", text: "Run make test-billing first.", anchors: ["billing/tests.py"] });
const hits = await ws.memory.search("how do we test billing", { k: 5 });
await ws.close();
```

```python
with open_workspace(root, run_id="run-42") as ws:
    ctx = ws.context.pack("Refunds are charged twice when a discount applies")
    ws.memory.remember({"kind": "procedure", "text": "Run make test-billing first."})
```

- **The binary finds itself**: `HK_ENGINE_BIN`, then the prebuilt platform package (npm
  `@harnesskit/engine-<platform>-<arch>`; PyPI `harnesskit-engine`, which puts it on PATH), then,
  inside this repository, `rust/target/release/hk-engine`, rebuilt automatically when missing or
  older than the Rust sources (`HK_ENGINE_AUTOBUILD=0` turns that off), then `PATH`. A missing
  binary is one typed error that says how to get it.
- **One process per root** per host process, reference-counted; it never keeps an idle Node
  process alive, is shut down at interpreter exit in Python, and exits by itself when its parent
  dies (stdin closes).
- **Crash recovery**: requests in flight fail with a typed `Crashed` error carrying the engine's
  stderr; the next call starts a fresh engine and re-initializes it. Timeouts restart the process
  (answers are ordered, so a late answer must not be misattributed).
- **Typed errors** (`EngineError` with stable codes: invalid params, unknown id, not found,
  crashed, timeout, closed) and typed results (TypeScript types, Python `TypedDict`s; snake_case
  data like the rest of HarnessKit's data, camelCase options in TypeScript).
- **Defaults that remove ceremony**: drafts get the workspace's provenance (`runId`, `source`);
  anchors may be unit ids or paths; times may be `Date`/`datetime`.
- Python is thread-safe and has `open_workspace_async` / `AsyncWorkspace` for asyncio.

## 8. Harness integration (TypeScript)

**Memory.** `ts/src/memory` keeps the harness-facing API (`openMemory`, project notes, the
procedural playbook, episodes, review, consolidation, `memory_search` / `memory_note`) and maps it
onto engine items; all storage, gating and ranking is the engine's. The file-based notes, proposal
files, playbook logs, SQLite episodes and the TypeScript gate are gone.

| Harness concept | Engine item |
|---|---|
| Project note | `note`; agent notes start `proposed` and are served once a second independent run writes the same note (merged at write time) or a person approves; anchors are file paths hashed from disk |
| Playbook bullet | `procedure` tagged `harness:<name>` and `phase:<id>`; `top(phase)` lists by helpful minus harmful; an update writes the same slot key (supersedes); `tag_helpful`/`tag_harmful` are feedback; `remove` retires |
| Episode | `episode`: symptom as title, symptom/cause/fix as text, links as detail, the run as session |

The run semantics stay in TypeScript: reads are journaled `pure` activities (`memory.index`,
`memory.read`, `memory.search`, `memory.top`, `memory.episodes.search`), so a replay returns what the
run saw; `run.started` records the snapshot id `hk-memory:<seq>:<head>` (filled in at boot); a
frozen run reads as of that log position (`as_of` on search, list and get) and refuses writes; a
resumed frozen run whose position no longer exists is refused. Ids are the engine's (`m` + 15 hex
digits). `ProposalResult.status` gains `accepted` (a person's write, served now) and `merged`.
`harnesskit memory review | approve | reject | consolidate` works on the engine's store.

**Several processes, one store.** Harness runs, the CLI and host agents may open the same
workspace at once. Writes take an exclusive lock on `<dir>/LOCK` and first catch up with what other
processes appended; every daemon request first picks up other processes' writes (a read of the log
header and length); a compaction by one process is a reload for the others. The code index does the
same: loads and writes are locked, and a writer that finds the log changed by another process writes
a full base instead of appending.

**Code context.** Every recipe's code tools (`codeTools`, `packs.code`) now include `code_index`, one
tool with the commands `locate`, `map`, `symbol`, `expand` and `slice` (one tool, so phases stay under
the router's deferral threshold and the core edit tools are never deferred). The triage pre-pass
(`localize.rank`) is the engine's `locate`; the bootstrap repository map and the multi-agent
supervisor's map are the engine's query-free `code.outline` (code files with their top-level
definitions, then other files). Engine work inside recipes is journaled as `pure` steps.

**Languages.** Besides the tree-sitter Python parser, a pattern-based parser covers JavaScript,
TypeScript, Go, Rust, Java, Kotlin, C#, Scala, Swift, C, C++, Ruby and PHP: definitions by language
family, bodies to the matching brace (template literals, nested `${…}` and Rust char literals
handled) or Ruby `end`, nesting, calls, base types, JavaScript/TypeScript imports, doc comments.

**Host mode.** `harnesskit init --agent <host>` registers a second MCP server next to the harness
server, `harnesskit-engine` (`harnesskit engine mcp`), so Claude Code, Codex, Cursor and the other
hosts get `context_pack`, the `code_*` tools and the `memory_*` tools directly; the AGENTS.md block
tells the agent when to use them. A unit an agent names by its short name (`total`, `Order.total`) is
resolved within the anchor's file. Checked with a live Claude Code run on a demo repository: it
called `context_pack` (which surfaced an earlier memory of the same bug), fixed the bug, verified it,
and recorded the lesson anchored to the fixed function (8 turns).

**Process lifecycle.** The TypeScript client stops an engine process after 30 s without requests and
restarts it on the next call (`idleMs`), so evals that open many repositories never accumulate
processes.

## 9. Distribution

`.github/workflows/engine-release.yml` builds `hk-engine` for linux-x64, linux-arm64, darwin-x64,
darwin-arm64 and win32-x64 on an `engine-v*` tag, smoke-tests each binary, packs the npm platform
packages and `harnesskit-engine` wheels (maturin, `bindings = "bin"`), attaches them to a GitHub
release and publishes them when the `NPM_TOKEN` and `PYPI_TOKEN` secrets exist. CI builds the
engine before the TypeScript and Python jobs and runs their client tests against it.

## 10. Measured

Tier 1 of the benchmark plan (retrieval, no model), through the real engine and the Python client
(`evals/memory/longmemeval_retrieval.py`; LongMemEval-S cleaned, 470 questions without
abstention, one fresh in-memory workspace per question, each round one `message` item):

| | all@1 | all@3 | all@5 | all@10 | all@20 | any@5 |
|---|---|---|---|---|---|---|
| Offline lab A: BM25 over sessions | 30.4% | 77.2% | 84.0% | 90.4% | 97.0% | 97.2% |
| Offline lab F: best stack | 29.6% | 78.1% | 86.0% | 91.9% | 96.4% | 98.1% |
| **hk-memory (engine)** | 28.7% | 77.7% | **85.3%** | **90.6%** | **97.2%** | 97.4% |

By type (all@5): knowledge update 95.8%, multi-session 72.7%, single-session assistant 100%,
preference 86.7%, single-session user 100%, temporal 77.2%. Latency (M-series laptop, including
the JSON round trip of 50 hits): ingest of a question's ~250 rounds, median 36 ms; search with
session grouping, median 11 ms, p90 14 ms.

Engine tests: `hk-core` 18, `hk-context` 18 + 7 + 4, `hk-memory` 6 + 7, `hk-engine` 7 + 4 (process
level); TypeScript client 9; Python client 6.

## 11. Limits and next steps

- Retrieval is lexical, graph, anchor and time; dense embeddings are not in yet (a local
  embedding model would need an ONNX runtime; measure on LongMemEval-M first).
- Time windows come from English relative phrases; questions without one rely on stored times.
- Entities are extracted without a model; callers can pass better ones.
- The pattern-based parser misses definitions it has no pattern for and can be confused by regular
  expression literals containing braces; tree-sitter grammars per language replace it one by one.
- Next: tiers 2–4 of the benchmark plan:
  LongMemEval-M retrieval, end-to-end answers with one reader and judge for every system
  (against Mem0 open source and Graphiti), agent memory (LongMemEval-V2, repeated-repository
  coding tasks), and poisoning, staleness, replay and scale.
