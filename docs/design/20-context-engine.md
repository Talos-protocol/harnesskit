# 20 — Context engine (Rust): deterministic code context for every harness

Status: **Built, phase 1–2** (2026-12-09): engine with the Python parser, and the daemon (JSON-RPC and MCP) · Covers: `rust/crates/hk-context`, `rust/crates/hk-contextd` · Next: harness integration (thin clients), WebAssembly build, more languages

The engine computes the context an agent needs (where the relevant code is, what is related to
it, and its text in the smallest useful form) so the model spends its steps on judgement
instead of search. Everything that can be computed is computed once, by code, deterministically;
the model adds intelligence on top. It is written in Rust and served by a daemon, so TypeScript
and Python harnesses and host agents (Claude Code, Codex, Cursor) all use one implementation.
There is no engine logic outside Rust.

Evidence for the design: the offline retrieval lab (the "Context Engine Research" report, 2026-12-08)
found that on 100 SWE-bench Lite issues, fusing a syntax-unit index, a file/name index and a
code graph ranked the gold file first for 47% of issues, against 31% for the 0.7 triage
pre-pass; and the Rust spike indexed a median repository about 9× faster than Python with the
same answers.

## 1. Architecture

```
files ──walk (.gitignore-aware)──> parser plugin (per language) ──> units, terms, calls, bases, imports
                                                                        │ (parallel, per file)
                                    snapshot (.harness/index/context-v1.bin) <── records ──┘
                                                                        │
              derived on open/refresh: unit BM25 · file BM25 · symbol tables · unit graph
                                                                        │
                         queries: locate · symbol · expand · slice · map  (deterministic)
                                                                        │
              hk-contextd: JSON-RPC (harnesses) · MCP (host agents) · CLI (scripts, CI)
```

### Units and edges

A **unit** is a module (the file), class, function or method. Its id is `"<path>::<qualname>"`
(`<module>` for the file), e.g. `django/db/models/query.py::QuerySet.update`. Paths are
workspace-relative with `/` on every platform.

| Edge | From → to | Resolution | Ranking weight (reverse: half) |
|---|---|---|---|
| `contains` | module → class/function; class → method; function → nested function | exact (syntax) | 1.0 |
| `imports` | module → module of the workspace | language resolver (Python: relative levels, `src/` and `lib/` roots, `from pkg import mod`) | 0.5 |
| `calls` | unit → definitions with the callee's last name | by name; skipped when a name has more than 8 definitions | 1.0 / number of targets |
| `inherits` | class → classes with the base's last name | by name, classes only, at most 8 | 1.0 |

Name-based edges are marked as such in this document; precise edges (SCIP indexes or a language
server) can be added later without changing the model.

### Language plugins

A language implements `parse::LanguageParser`: `accepts(path)`, `parse(path, bytes) -> ParsedFile`
(units in source order with spans, signatures, docstring summaries, term bags over a file-local
vocabulary, callee and base names, imports), `resolve_import`, and `is_test_path`. Parsers are
pure (no file system access) and run in parallel. Everything after parsing is language-neutral.
A new language is a tree-sitter grammar crate, a walk over its definition, call and import nodes,
an import resolver, and golden tests. **Python** is the only parser in this phase:

- units: module, classes, functions, methods (functions directly in a class body), nested
  functions, definitions inside `if`/`try`/`with`/`for`/`while`/`match` blocks; decorated
  definitions keep their decorators in the span;
- signatures: `def name(params) -> ret`, `async def ...`, `class Name(bases)`, whitespace collapsed;
- terms per unit: path words, qualname words (×3), the docstring, and the first 6,000 bytes of the
  unit's source; terms split camelCase, snake_case and acronyms and add the joined form
  (`getQuerySet` → `get`, `query`, `set`, `getqueryset`);
- calls of nested definitions count for their parents too; bases skip keyword arguments
  (`metaclass=`);
- files with syntax errors are indexed from their valid parts (tree-sitter error recovery);
  invalid UTF-8 is read lossily; files over 2 MiB are skipped and reported.

## 2. Queries

| Query | Returns |
|---|---|
| `locate(query)` | files and units ranked for a natural-language description (issue, task, question, traceback) |
| `symbol(name)` | definitions by bare name, qualname, dotted path (`pkg.mod.Class.method`) or unit id |
| `expand(ids, edges, direction, hops)` | units reached by following edges in or out, nearest first |
| `slice(id, form, max_tokens)` | `name`, `signature` (with doc), `skeleton` (signature plus nested signatures), `body` or `file` |
| `map(query, budget_tokens)` | a ranked outline (files in rank order, `line: signature` per unit) cut to a token budget |

`locate` fuses three rankings by reciprocal rank (k = 60), the method that won the retrieval lab:

1. **lexical**: BM25 (k1 1.2, b 0.75) over unit term bags, top 300;
2. **path**: BM25 over each file's path words (×2) and defined names, top 200, plus a boost of 25
   for files the query names (a path or a dotted module);
3. **graph**: personalized PageRank (damping 0.85) seeded by definitions the query names
   (identifiers in backticks, dotted names, CamelCase, snake_case, traceback frames; names with at
   most 10 definitions), files it names, and the top 20 lexical hits weighted by score. PageRank is
   computed by local push (Andersen–Chung–Lang) with ε = 1e-6 × degree, so its cost follows the
   query's neighbourhood, not the repository size.

Files fuse all three (top 100 each); units fuse lexical and graph (top 200 each). Within the top
50 of every list, test files (per the language's `is_test_path`) move after non-test files.

## 3. Determinism

The same file contents and query give byte-identical answers regardless of thread count,
platform, or the order in which files were indexed:

- units are numbered in path order, then source order; every tie is broken by that number or by
  path/id strings;
- BM25 sums query terms in the order of their strings, never their interned ids;
- edges are sorted on the full key (including weight) before merging; PageRank processes a FIFO
  queue seeded in node order;
- every answer carries `engine_version` and `index_hash` (SHA-256 over engine version, paths and
  content hashes), so a journaled query can be audited and replayed.

Tests check this directly: an engine whose interner has a different history and another thread
count returns identical JSON (`tests/engine.rs`), and PageRank is compared bit for bit across
input orders and against an exact power-iteration reference (within 1e-6).

## 4. Freshness and persistence

- **Incremental refresh**: files are re-read only when size or modification time changed, and
  re-parsed only when their SHA-256 changed. Derived structures are rebuilt only when something
  changed.
- **Snapshot**: `<root>/.harness/index/context-v1.bin` — magic, format version, SHA-256 of the
  payload, bincode payload (records with file-local terms interned). It is written atomically
  (temporary file, fsync, rename). A snapshot from another engine version, another parser set,
  with a bad checksum or unreadable is discarded and the engine re-parses; a snapshot that cannot
  be written never fails a refresh.
- **Daemon policy**: before each query the daemon refreshes if `refresh_interval_ms` (default
  1,000; 0 means every query) has passed since the last refresh, so edits during a run are seen
  without a stat walk per call.

## 5. Daemon protocol (`hk-context/1`)

Transport: JSON-RPC 2.0, one JSON message per line on stdio; diagnostics only on stderr. Batches
are supported; messages over 16 MiB are rejected without buffering them.

| Method | Params | Result |
|---|---|---|
| `initialize` | `root?`, `persist?`, `threads?` (1–256), `max_file_bytes?`, `refresh_interval_ms?`, `client?` | `{protocol, engine_version, stats}`; repeated calls must name the same root |
| `locate` | `query`, `max_files?` (20, ≤ 500), `max_units?` (30, ≤ 1,000) | `{engine_version, index_hash, mentions, files[], units[]}` with per-hit `score` and `sources` (rank in each fused list) |
| `symbol` | `name`, `limit?` (20) | `{engine_version, index_hash, units[]}` |
| `expand` | `id` or `ids[]` (≤ 100), `edges?`, `direction?` (`in`/`out`/`both`), `hops?` (1–5), `limit?` (50) | `{engine_version, index_hash, hits[]}`; each hit has `unit`, `via`, `edge`, `direction`, `hops` |
| `slice` | `id`, `form?` (`body`), `max_tokens?` | `{id, path, form, start_line, end_line, text, tokens, truncated, stale, engine_version, index_hash}` |
| `map` | `query`, `budget_tokens?` (1,000, ≤ 100,000) | `{engine_version, index_hash, text, units[], tokens, truncated}` |
| `refresh` | — | the refresh report |
| `stats` | — | files, units and edges by kind, terms, languages, snapshot, last refresh |
| `shutdown` | — | `null`; the daemon exits after answering |

Errors: `-32700` invalid JSON, `-32600` invalid request, `-32601` unknown method, `-32602` invalid
params (unknown fields are rejected), `-32603` internal error (a caught panic; the engine is
reopened on the next call), `-32001` engine error (I/O, snapshot), `-32002` not initialized,
`-32004` unknown unit id.

**MCP** (`hk-contextd mcp`, protocol revisions 2025-06-18, 2025-03-26, 2024-11-05): tools
`code_locate`, `code_map`, `code_symbol`, `code_expand`, `code_slice`, `code_index_status`, all
read-only. Results carry a compact text rendering for the model and the full JSON as
`structuredContent`; tool failures return `isError: true` so the model can correct itself.

**CLI**: `hk-contextd index | locate | map | symbol | slice` for scripts and CI, with the same
options (`--root`, `--no-persist`, `--threads`, `--max-file-bytes`).

## 6. Performance and quality gates

Measured on the 100 registered SWE-bench Lite issues of the retrieval lab (real repositories at
the issue's commit: median 1,407 Python files, 35,178 units, 229,959 edges), release build,
Apple M4 with 10 cores, on a machine with other load (load average about 5), 2026-12-09.

| Gate | Target | Median | 90th percentile | Max | Verdict |
|---|---|---|---|---|---|
| Cold index (walk, read, hash, parse, build) | < 1 s | 391 ms | 1,053 ms | 1,306 ms (SymPy) | met at the median |
| Warm open from snapshot | < 50 ms | 110 ms | 129 ms | 248 ms | **missed**; see below |
| `locate` | < 20 ms | 14.2 ms | 18.4 ms | 33.9 ms | met |
| `map` (1,000-token budget) | — | 13.5 ms | 16.9 ms | 101 ms | — |
| Peak memory, cold index | < 200 MB | 182 MB | 408 MB | 522 MB | met at the median |
| Identical answer after reopening from the snapshot | 100% | 100 of 100 | | | met |

Quality, same metrics as the retrieval lab (gold files from SWE-bench, gold functions from the
gold patch):

| Metric | Engine | Python lab, same method | 0.7 triage pre-pass |
|---|---|---|---|
| Gold file ranked first | 46% | 47% | 31% |
| Gold file in the top 5 | 73% | 74% | 63% |
| Gold file in the top 10 | 82% | 84% | 72% |
| Gold function in the top 10 units | 53% | 52% | — |
| Gold function inside a 1,000-token map | 70% | 66% | — |

The engine reproduces the lab within one or two tasks on every metric; the small differences
come from tree-sitter versus Python's `ast` and from the push PageRank.

**Warm open misses its target.** About half of the 110 ms is decoding the snapshot (per-unit
strings) and half is rebuilding the derived indexes and graph (about 45 ms for 35,000 units). The
daemon opens once per session and then stays warm, so this cost is paid once; the fix, if it
matters, is persisting the derived structures in a zero-copy layout (for example rkyv over a
memory map), which is planned with the WebAssembly work.

Diagnostics: `HK_CONTEXT_PROFILE=1` prints per-phase timings of refresh, build and ranking to
stderr.

## 7. Security and limits

- The engine only reads files under the workspace root that the walk yields (no symlinks unless
  enabled), writes only its snapshot under `.harness/index/`, and makes no network calls.
- File contents returned by `slice` are data: hosts must treat them as untrusted, as with any tool
  output.
- `#![forbid(unsafe_code)]` in both crates; tree-sitter's C core is the only unsafe code linked.
- Not yet: languages other than Python, precise (type-aware) cross-references, vector search,
  text corpora (Markdown, fetched pages) and the multi-hop `chain` query for research.

## 8. Next phases

1. **Harness integration**: thin protocol clients (TypeScript and Python, transport only) replace
   `localize.ts`, the regex repository map and the research word-count search; agent tools
   `code_locate`, `code_symbol`, `code_expand`, `code_map`; queries journaled as activities; a live
   Modal round against 0.7.
2. **WebAssembly build** of the engine (WASI) for platforms without a native binary, checked for
   identical answers against native.
3. **Breadth**: TypeScript/JavaScript, Go, Java and Rust parsers; SCIP-backed precise edges; a text
   parser (sections and entities) with the multi-hop `chain` query; prebuilt binaries per platform.
