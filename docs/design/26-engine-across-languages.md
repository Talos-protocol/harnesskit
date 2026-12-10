# 26 — The harness engine across languages: one co-iterator, three transports

Status: **Built and tested** (2026-12-10) · Covers: `rust/crates/hk-harness/src/{session,host,launch,server,sandbox}.rs`, `rust/crates/hk-py`, `rust/crates/hk-node`, `python/src/harnesskit/harness`, `ts/src/harness` · Builds on: doc 25 (harness engine)

The harness engine is Rust. Python, TypeScript and any other language use it without
re-implementing any of it: they start a run, and answer what the run asks of them.

## 1. The shape: a run is a co-iterator

```
host language                               engine (Rust, its own thread)
session = start(launch spec)          ──►   builds the harness, starts the loop
effect  = session.next()              ◄──   {"kind": "tool", "name": "fx_rate", "input": {...}}
effect  = session.next(reply)         ──►   the reply goes in; the loop runs on
                                      ◄──   {"kind": "check", "id": "...", "submission": {...}}
…                                           …
                                      ◄──   {"kind": "done", "result": {...}}
```

The engine owns everything that decides quality: the loop, the model profile, context
management, call repair, checks and their policy, the advisor, the journal, the sandbox. The host
owns only what a user writes in their language, as **effects** the engine yields:

| Effect | The host returns |
|---|---|
| `model` (`role`, `request`) | a step result, or `{"error": {"kind": "transient" \| "overflow" \| "unsupported" \| "fatal", ...}}` |
| `tool` (`name`, `input`) | a string, `{"content", "is_error"}`, or `{"error"}` |
| `check` (`id`, `submission`) | `true`, a feedback string, `{"pass", "feedback", "kind", "hard"}` |
| `provide` (`name`, `task`, `budget_tokens`) | context text, or null |
| `land` (`submission`, `support`, `landed`) | anything (recorded) |
| `recall` / `remember` | memory items / nothing |
| `event` (with `progress`) | nothing |

A run ends with `done` (the result) or `error` (a message). The host chooses which effects exist
by what it declares in the launch spec (`host.tools`, `host.checks`, `host.providers`,
`host.land`, a host model, `memory: "host"`); a run with none of them yields only `done`.

Why a co-iterator, not callbacks from Rust into Python or JavaScript: the engine never calls
host code, so there is no GIL to take from a Rust thread, no re-entrancy into the event loop, and
no host exception unwinding through Rust. Each language steps the run in its own idiom (a
Python generator's `send`, a JavaScript async generator's `next`), sync or async.

## 2. One launch path

The command line, the stdio server and both bindings describe a run as one JSON **launch spec**
and call one function (`launch::execute`):

```json
{
  "protocol": "hk-harness/1",
  "harness": "analyze",                 // a preset, a spec file path, or an inline spec object
  "root": "data/",
  "task": "What is the total amount of paid orders?",
  "model": {"ref": "openai-compatible:ollama/qwen3:8b", "host": true},   // or "<provider>:<model>"
  "advisor": "anthropic:claude-opus-5-5",
  "memory": "engine",                   // none | working_state | lessons | engine | host
  "sandbox": "auto",                    // auto | os | none
  "host": {"tools": [...], "checks": [{"id": "...", "hard": false}], "providers": ["..."], "land": true},
  "run_id": "...", "seed": 1, "trace": false, "progress": false
}
```

Unknown fields are errors, so a typo is never silently ignored.

## 3. Three transports, the same messages

| Transport | Where the engine runs | For | Built by |
|---|---|---|---|
| stdio protocol (`harnesskit serve`) | a child process | any language; isolation | `cargo build -p hk-harness` |
| Python (`hk_harness_native`, PyO3, abi3 ≥ 3.11) | in process; `next` releases the GIL | Python, fastest | `python/scripts/build_native.py`; wheel `harnesskit-harness-native` |
| Node (`hk-harness.<platform>-<arch>.node`, N-API) | in process; `next` runs on the libuv pool and returns a Promise | Node, fastest | `ts/scripts/build-native.ts`; in the platform npm package |

Every transport passes JSON text, so the Python and TypeScript clients run the same code against
either one and pick the native one when it is installed (`transport="auto"`, or `HK_HARNESS_TRANSPORT`).

**The stdio protocol**, JSON-RPC 2.0, one message per line:

| Method | Params | Result |
|---|---|---|
| `initialize` | — | `{protocol, engine_version, presets, effects}` |
| `session.start` | a launch spec | `{session, effect}` |
| `session.next` | `{session, reply}` | `{effect}` |
| `session.cancel` | `{session}` | null; keep answering until `done` |
| `session.close` | `{session}` | null |
| `shutdown` | — | null |

A client in a language with no binding is a loop: start, then answer each effect with
`session.next`. Sessions run concurrently in one server process.

## 4. The clients

Python (`harnesskit.harness`):

```python
from harnesskit.harness import Harness

h = Harness("analyze", root="data/", model="openai-compatible:ollama/qwen3:8b", memory="engine")

@h.tool(read_only=True)
def fx_rate(currency: str) -> str:
    "The exchange rate from a currency to EUR."
    return "1 USD = 0.92 EUR"

@h.check()
def mentions_currency(submission):
    return "USD" in submission["answer"] or "Say which currency the amount is in."

result = h.run("What is the total amount of paid orders?")        # or: await h.run_async(...)
```

TypeScript (`ts/src/harness`):

```ts
const h = new Harness("analyze", { root: "data/", model: "openai-compatible:ollama/qwen3:8b" })
  .tool("fx_rate", { description: "Exchange rate to EUR.", inputSchema: {...}, readOnly: true }, async ({ currency }) => "1 USD = 0.92 EUR")
  .check("mentions_currency", (sub) => String(sub.answer).includes("USD") || "Say which currency the amount is in.");
const result = await h.run("What is the total amount of paid orders?");
```

Both offer:
- `h.model(fn)`: make the model calls with any SDK; throw `ModelError(kind=...)` to say how a call failed;
- `h.provider`, `h.land`, `h.memory_store` / `memoryStore`, and `on_event` / `onEvent` for live progress;
- `h.start(task)` to step a run by hand, as a co-iterator;
- tool schemas taken from the function's type hints (Python), or given (TypeScript).

## 5. Robustness

| Failure | What happens |
|---|---|
| A tool, check, provider or land function throws | The client turns it into an error reply. Tool: the model sees the error. Check: inconclusive, never a block. Model: classified (`ModelError`) or fatal |
| The engine panics | The session ends with an `error` effect; the host process is untouched |
| The engine process dies (stdio) | Waiting calls fail with its stderr; the next session starts a new process |
| The host stops answering, or closes the session | The engine thread is released: every pending and later effect fails as "host gone", which ends the run |
| The host process exits | The server's stdin closes; it cancels and closes every session and exits |
| Cancel | The run stops at the next step boundary with outcome `stopped`; the journal records it |
| Two processes on one run | The second is refused (an OS file lock on the run directory) |
| A crash mid-run | The journal resumes it: same `run_id`, completed steps are read back, not re-run |
| A malformed spec or reply | An `error` effect or an error reply that names the field; never a half-read spec |
| A host model that sends no `model` or `usage` | Filled in from the request |
| A host check that says `hard` | Only if declared hard: the declaration is the ceiling |

**Sandbox.** The model's commands (the `shell` tool, and test runs that execute code the model
wrote) run in the platform sandbox: Seatbelt on macOS (no outbound network; writes only in the
workspace and temporary directories), bubblewrap on Linux (no network; read-only file system
except the workspace and a private `/tmp`). `auto` uses it when it works on the machine (probed
by running a command) and records `sandbox: none` otherwise; `os` refuses to run without it.
The run's `environment` field and the journal say which applied, and the `shell` tool's
description states only what is enforced. Harness authors' own commands (spec tools and checks)
are not sandboxed.

**Memory.** `memory: "engine"` keeps lessons in the memory engine (`hk-memory`, doc 21):
SQLite, gated writes, provenance, keyed lessons that supersede older values with history kept.
`"host"` keeps them in the host's store; `"lessons"` in a JSON file.

## 6. Tested

| What | Where |
|---|---|
| Host-supplied model, tools, checks, context and landing; spec and host errors; cancel and close; run locking; progress events | `rust/crates/hk-harness/tests/session.rs` (in process) |
| The stdio server: concurrent sessions, malformed input, ended sessions, exit when stdin closes | same file, against the binary |
| Verdict and tool-reply shapes; host hardness ceiling | `hk-harness/src/host.rs` |
| Sandbox enforcement: writes outside the workspace and outbound connections refused | `hk-harness/src/sandbox.rs` (macOS here; Linux when bubblewrap runs) |
| The memory engine as the long-term store, superseding keyed lessons across runs | `hk-harness/src/lessons.rs` |
| The Python client on both transports: handlers, contained failures, stepping and cancel, spec errors, async handlers, sandbox, host memory | `python/tests/test_harness.py` (12) |
| The TypeScript client on both transports, and four concurrent runs on one engine process | `ts/test/harness-client.test.ts` (9) |
| The Python wheel installs into a clean environment and runs | built with maturin locally |

Totals after this change: Rust 162, Python 55, TypeScript 657, all passing.

## 7. Limits

- **The Linux sandbox is untested here.** It was written for bubblewrap and is probed before use;
  CI runners and container runtimes that forbid namespaces fall back to `none` (and `os` refuses).
  Windows has no sandbox.
- **Windows** is not built or tested: the platform packages list it, process-group kill on timeout
  is Unix-only.
- **A host that never answers** keeps its session's engine thread waiting; timeouts are the
  host's to set. Closing the session or exiting releases it.
- **Host mode (MCP), the multi recipe and the TypeScript CLI's `run`** still use the TypeScript
  kernel; they are the next things to move.
- **No live-model run yet** (doc 25 §11).
