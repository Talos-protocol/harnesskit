# 25 — Harness engine (Rust): a general kernel, and harnesses as configurations

Status: **Built and tested offline; not yet measured with a live model** (2026-12-10) · Covers: `rust/crates/hk-kernel`, `rust/crates/hk-harness`, `ts/src/evals/lift/agents/engine.ts`, `evals/experiments/engine-1-*-modal.json` · Builds on: doc 17 (adaptive harness), doc 19 (decision points), docs 20, 21, 24 (engines), doc 22 (gate policy), doc 23 (release evals)

The harness is now an engine in Rust with no domain in it, and a harness is a configuration of
that engine. Coding, triage and research are three configurations; a data-analysis harness is a
fourth; a user's own is a JSON file. The engine is built for the case the earlier rounds lost: a
weaker model, where the harness has to do more of the work.

What this document does not claim: a benchmark result. Everything below is verified with scripted
models, a local HTTP server and the benchmarks' own graders. The registered experiments in §9 are
the measurement.

## 1. Why a new kernel

The measurements said three things (docs 18, 19, 22, 23, and the hybrid pilots):

- The parts that work call no model: the code index (gold file first for 46% of issues against
  31%) and the evidence engine (every supporting paragraph in the top 8 for 40.8% against 16.9%).
  The model often did not use them, because they were tools it had to think of calling.
- Checks on the model's own artefacts rejected right work about as often as wrong work (41% of
  172 rejections were of right work); objective checks never did.
- The loop itself lost weak models' work to things code can fix: sampling at the endpoint's
  default temperature (12–29% of tasks flip between identical runs), a finish that could not be
  forced, an edit tool that failed on indentation, context settings written for another model's
  window.

And the TypeScript kernel was shaped like a coding task in ten places: text-only messages, a
submit tool every phase must end with, a sandbox and a repository in every session, context
policy as four numbers, one memory strategy, three decision points in a closed type.

## 2. Shape

```
hk-kernel   model profile · journal · loop · context engine · memory policies · control · checks · adapters
               ▲ Environment (the world and its actions) · ContextProvider · Check · MemoryPolicy · Controller
hk-harness  workspace · corpus · data environments │ presets: solve, locate, answer, analyze, bare │ spec files │ hk-harness (CLI)
               ▲ hk-context (code index) · hk-evidence (passages) · SQLite
```

The kernel knows five contracts and nothing about code, documents or tables:

| Contract | What it is | Built in |
|---|---|---|
| `Environment` | The world: its tools are the action space. Optional initial observation, episode status (`done`, `score`), snapshot and restore | none (answer from the task alone) |
| `ContextProvider` | Context computed by code before the first step and placed in the first message | closure provider |
| `MemoryPolicy` | Four hooks: recall at start, observe each call, a tail shown every step, write at the end | none, working state, long-term over any store, stacks of these |
| `Controller` | Answers named decision points (`start`, `step`, `check_failed`, `before_accept`, or a harness's own) with continue, nudge, consult, retry, accept or stop | rules as data |
| `Check` | Verifies a submission: pass, hard failure, soft failure, or inconclusive | closure check |

Messages carry text, images, tool calls and tool results; a tool result may contain an image.

## 3. The model profile

A harness never names a context budget, a temperature or a caching scheme. It runs on a
`ModelProfile`, chosen from the model ref and overridable field by field:

| Field | What the kernel does with it |
|---|---|
| `tier` (weak, mid, strong) | How much working guidance the system prompt carries |
| `context_window`, `max_output_tokens` | The prompt budget; context maintenance aims inside it |
| `temperature`, `unstick_temperature`, `seeded` | Low temperature and a per-step seed on open models; a hotter step after a detected loop |
| `parallel_tool_calls` | Whether the guidance asks for one call per step |
| `forced_tool_choice` | Whether a finish can be forced by `tool_choice` |
| `strict_tools` | Schema-constrained tool arguments where the endpoint has them |
| `cache` (none, automatic, explicit) | Explicit: breakpoints on the system prefix and the end of the conversation |
| `append_only` | Providers that bind reasoning to the earlier conversation: no per-step tail, history edited only under real pressure, reasoning no longer replayed after an edit |
| `view_lines`, `max_result_chars` | Tool result sizes |

An endpoint that rejects a feature (a 400 naming `tool_choice`, `seed`, `temperature`, `strict`)
is reported as unsupported; the kernel drops that feature for the rest of the run and goes on.

## 4. What the loop does around the model

One conversation, held by one model. In order:

1. **Front-loads context.** The first message is the task, the environment's observation, each
   provider's pack, and recalled memory, labelled as found by search and to be verified.
2. **Makes calls usable.** Arguments that are not valid JSON are repaired when the intent is
   unambiguous. Arguments are coerced to the schema (a number or boolean sent as a string, a list
   sent as a JSON string or a single value, a known alias of a missing argument). A near-miss tool
   name runs as the tool it means. A call written as text (`<tool_call>` or a JSON object naming a
   tool) is recovered. An error names every problem and shows the tool's signature.
3. **Stops loops.** The third identical call in a row is not run. Three failures in a row, or
   four repeats of earlier calls among the last six, count as stuck: the advisor is consulted if
   there is one, else the model is told to change approach, and the next step samples hotter.
4. **Keeps the view inside the window** (§5).
5. **Finishes.** A reply with no tool call gets a reminder; a second one in a row gets a
   reminder and a forced tool call. With steps exhausted, one extra step offers only the finish
   tool, chosen by name.
6. **Verifies** (§6) and **never ends empty-handed**: the accepted result, else the last
   submission flagged with what failed, else a result computed by the harness's fallback.
7. **Lands the result** where it is expected (a file, a cleaned short answer).

Every model call, tool call, check, decision and landing is a journaled activity in the
`harnesskit/0.1` event format. A crashed run resumes from its journal; a finished run replays
without a model; resuming with a different harness definition is detected and refused.

## 5. Context engine

The loop keeps the full history. Each step sends a view of it, shrunk by three means in order:

1. **Supersession.** A read of a resource that a later call read again or changed becomes a
   one-line stub. Environments declare what a call touches (`Read`, `ReadPart`, `Write`).
2. **Pressure clearing.** Above 75% of the prompt budget, the oldest large results are stubbed,
   re-fetchable ones first, down to 50%.
3. **Compaction.** If that is not enough, the oldest turns are replaced by a digest built by
   code from the trace: what was changed, read and run, what failed, and the model's own notes.
   No model summarises itself.

Maintenance runs in batches (every 8 turns, or when pressure forces it), so between batches the
sent prefix is byte-identical and prompt caches keep hitting. Everything removed stays readable
through `artifact_read`, by handle or by search. Results longer than the profile's limit are
shortened on arrival (head and tail inline, the whole text as an artifact). Characters per token
are calibrated from each step's reported usage. A context overflow reported by the endpoint
shrinks the view and retries.

## 6. Checks

A check's verdict says how far it can be trusted (doc 22, now the kernel's only policy):

| Verdict | Example | Effect |
|---|---|---|
| hard | no file changed; a changed file does not parse; a test that passed before now fails; a reported path does not exist; the final query does not run | Feedback and another attempt, up to `max_attempts`. Then the result is still reported, with support `rejected` |
| soft | the model's own tests fail; the answer is not in any passage; numbers not in the query's result | One round of feedback (the controller's `soft_retries`), then accepted as `unverified` |
| inconclusive | no test command; the suite timed out | Neither passes nor fails; support `partial` |

A harness lists checks or failure kinds as `advisory`: recorded, never blocking. A repeated
failure of the same check and kind says so and asks for a different approach. When the
environment can snapshot, the best attempt's state is restored if a later attempt is worse.

## 7. The advisor

A second, stronger model can be attached. It is consulted at decision points, never handed a
phase: when the run is stuck, and for a plan or a review when the harness asks. It receives a
compact pack (the task, the last calls as one line each, the working state, the latest result or
the review material), not the transcript, and has no tools. A review that does not approve
returns to the model as feedback once. Advisor calls are budgeted (`max_consults`, default 3),
journaled, and counted under the advisor's own model.

This is the shape the hybrid pilots pointed to: routing whole phases to a cold subagent cost
2.7× the tokens on triage, while an optional helper was used in 0 of 40 trials.

## 8. Harnesses

### Presets (`hk-harness harnesses`)

| Preset | Environment | Front-loaded | Result | Hard checks | Soft checks | Lands |
|---|---|---|---|---|---|---|
| `solve` | workspace | ranked code map; small relevant files whole; the test command and what fails before the change | `submit{summary}` | a change exists; changed files parse; no test that passed before fails | tests the run added fail | case file with changed files |
| `locate` | workspace, read-only, no shell | ranked files and matching definitions | `report{files, reason}` | at least one reported path is a file | every file is a test | `localization.json`: the model's files (resolved to real paths), then the index's, five in all |
| `answer` | corpus | the whole corpus when it fits (ranked), else the best eight passages | `answer{steps, answer}` | not a non-answer | answer appears in a passage; answer is the last step's; each step's passage contains its answer | `ANSWER.txt`: cleaned, in the corpus's wording |
| `analyze` | data (CSV, SQLite, read-only) | schema, row counts, sample rows | `answer{sql, answer}` | the final query runs | numbers in the answer are in its result; the query returns rows | `answer.json` |
| `bare` | workspace without the code index | nothing | the final text | — | — | — |

The workspace tools are built for small mistakes. Search falls back to ignoring case, then to
file names. An edit whose text differs from the file only in trailing whitespace or indentation
applies (re-indented to the file); an ambiguous one names the lines; a missing one shows the
closest text in the file. An edit or write that would break a file that parsed is undone and
reported. Each successful edit returns the changed lines.

### Spec files

A harness can be declared as JSON, with tools, checks and the landing step as commands in any
language (`rust/crates/hk-harness/src/spec.rs`):

```json
{
  "name": "stock",
  "instructions": "You answer questions about stock levels.",
  "environment": {"kind": "workspace", "read_only": true},
  "tools": [{"name": "stock_level", "description": "Units in stock for an item.",
             "input_schema": {"type": "object", "properties": {"item": {"type": "string"}}, "required": ["item"]},
             "command": "python3 \"$HK_SPEC_DIR/stock.py\""}],
  "finish": {"name": "reply", "schema": {"type": "object", "properties": {"units": {"type": "integer"}}, "required": ["units"]}},
  "checks": [{"id": "units.positive", "hard": true, "command": "python3 \"$HK_SPEC_DIR/check.py\""}],
  "land": {"command": "python3 \"$HK_SPEC_DIR/land.py\""},
  "budgets": {"max_steps": 20}
}
```

A tool gets its arguments on stdin; a check gets the submission and passes with exit 0, could
not run with exit 2, and fails otherwise with stdout as feedback. A check is soft unless the
spec says `"hard": true`. `"extends": "solve"` starts from a preset. Unknown fields are errors.

### Command

```bash
harnesskit run --harness solve --root . --task "add(2, 3) returns -1; fix it" \
  --model openai-compatible:vllm/Qwen/Qwen3-Coder-30B-A3B-Instruct
harnesskit run --harness answer --root ws/ --task-file q.txt --model anthropic:claude-haiku-5-5 \
  --advisor anthropic:claude-opus-5-5 --review
harnesskit run --harness ./stock.json --root data/ --task "How many gadgets?" --model openai-compatible:ollama/qwen3:8b
hk-harness profile --model openai-compatible:modal/Qwen/Qwen3-Coder-30B-A3B-Instruct
```

`--sandbox auto|os|none` sets the isolation of the model's commands (doc 26 §5);
`--profile '{"context_window": 32000}'` overrides profile fields; `--trace` writes every request
the model received to `.harness/runs/<id>/requests/`; `--run-id` resumes; `--memory` keeps
lessons across runs: `--memory engine` uses the memory engine (off by default, so benchmark
tasks stay independent). `harnesskit serve` is the engine for other languages (doc 26). The journal, the case
file and the result are in `.harness/runs/<id>/`.

Adapters, raw HTTP in Rust: OpenAI-compatible Chat Completions (vLLM, Ollama, LM Studio,
OpenRouter, Groq, Together, DeepSeek, a vLLM server on Modal, the Kaggle proxy, or
`HK_OPENAI_BASE_URL`), Anthropic Messages, and a scripted model for tests.

## 9. Measuring it

`kind: "engine"` is a lift agent (`ts/src/evals/lift/agents/engine.ts`): the runner starts the
binary in the benchmark's prepared workspace and the benchmark's own collector and grader read
what the engine landed. Its `bare` condition is the `bare` preset.

`python3 evals/experiments/engine/make_engine.py` registered three experiments, each with the
same open model in four cells: the plain TypeScript loop, the TypeScript adaptive recipe, the
engine's kernel alone, and the engine's preset. Three trials per cell.

| Experiment | Benchmark | Tasks | Confirmatory comparison |
|---|---|---|---|
| `engine-1-research-modal` | MuSiQue-Ans (exact match) | 60 fresh | `answer` preset vs. plain loop |
| `engine-1-triage-modal` | SWE-bench Lite file localization (Acc@1) | 40 fresh | `locate` preset vs. plain loop |
| `engine-1-coding-modal` | ClassEval (hidden tests) | 30, drawn from the whole set | `solve` preset vs. plain loop |

ClassEval has six tasks no experiment has touched, so the coding experiment draws from all of
it; the engine was not developed against any ClassEval task. Read that one as development-grade.

```bash
uvx --from modal python evals/modal/run.py deploy      # the image now builds hk-harness too
uvx --from modal python evals/modal/run.py launch engine-1-research-modal engine-1-triage-modal engine-1-coding-modal --shards 8
uvx --from modal python evals/modal/run.py merge  engine-1-research-modal engine-1-triage-modal engine-1-coding-modal
node ts/src/evals/cli.ts lift analyze evals/experiments/engine-1-research-modal.json
```

## 10. Tested

| What | Where | Count |
|---|---|---|
| Kernel units: profiles, journal, tool argument handling, context engine, memory, control, adapters' wire mapping | `hk-kernel` unit tests | 28 |
| The loop with a scripted model: replay, call repair, repeat blocking, hard and soft checks, never empty-handed, advisor, degradation, working-state tail | `hk-kernel/tests/run_loop.rs` | 10 |
| Both HTTP adapters against a local server: request bodies, caching marks, error classes, retry without a refused feature | `hk-kernel/tests/http_adapters.rs` | 2 |
| Environments and support code | `hk-harness` unit tests | 13 |
| Presets end to end on temporary repositories, a corpus and a CSV directory; a spec file; the binary with resume | `hk-harness/tests/presets.rs` | 7 |
| The engine as a lift agent on a real MuSiQue task, graded by the benchmark's grader | `ts/test/lift-engine-agent.test.ts` | 3 |

## 11. Limits and next steps

- **No live-model run yet.** No endpoint was available where this was built. The prompts, the
  profile defaults and the thresholds (stuck at three errors, maintenance every eight turns,
  water marks at 75% and 50%) are reasoned from the earlier rounds, not tuned.
- **Bindings.** Built: Python (PyO3) and Node (N-API) in process, and the stdio protocol for any
  language; tools, checks, context, landing, memory and the model call can be written in the host
  language (doc 26). Environments and controllers are still Rust-only.
- **The TypeScript kernel still exists.** Host mode (MCP), the multi recipe and the pipeline
  strategies run on it. They move, or are retired, after the engine is measured.
- **Memory.** `memory: "engine"` keeps lessons in `hk-memory` (doc 26 §5). The only lessons
  written are code-derived (the test command). Memory is off in the registered experiments.
- **Environments keep their own state.** A resumed run replays tool results from the journal
  without re-running them, so an environment whose state is only in memory must rebuild it.
- **Not built:** streaming, parallel candidates in the engine, a learned controller, OpenAI
  Responses and Gemini adapters in Rust, the Kaggle proxy's renewing credentials file.
- **Languages.** Syntax checks cover Python and JSON; test discovery covers pytest, unittest,
  npm, cargo, go and make. The code index is strongest on Python (doc 20).

## 12. Host mode: the engine inside Codex and Claude Code

`harnesskit mcp --harness <preset or spec> --root <workspace>` serves one harness run over MCP
for an agent that brings its own loop (`rust/crates/hk-harness/src/mcp.rs`, on the kernel's
external driver, `hk-kernel/src/service.rs`).

| What the agent calls | What the engine does |
|---|---|
| `hk_start(task)` | Opens the run and returns the brief: the environment's observation, every provider's pack (code map, small relevant files, what the tests say now; or every passage; or the schema), recalled lessons, and how to finish |
| the harness's tools (`fs_*`, `code_*`, `shell`, `search`, `data_sql`, …) | Coerces arguments, resolves near-miss names, blocks a third identical call, shortens long results to an artifact, runs the shell in the sandbox, journals every call |
| the finish tool (`submit`, `report`, `answer`) | Runs the checks with the kernel's policy: a hard failure returns the reason and the attempts left; a soft one gets one round of feedback; then it accepts, lands the result and writes the case file |
| (the session ends) | Without an accepted result, lands the last submission or the harness's fallback, flagged `unverified` or `rejected` |

What stays with the agent: its loop, its context, its own tools (the checks judge the workspace
and the submission, whichever tools made them), its model and sampling. The journal records
`driver: "external"` and the agent's name. An agent's session cannot be resumed: a run id that
already has a journal is refused.

**In the eval runner**, a `cli` agent with `"host_engine": "rust"` starts this server as the
CLI's only MCP server (Codex: `-c mcp_servers.harnesskit.*`; Claude Code: `--mcp-config` with
`--strict-mcp-config`), with the benchmark's harness as the preset (coding → solve, triage →
locate, research → answer), the task file and the trial's run id, and installs nothing else.
Tested with fake Codex and Claude Code CLIs that drive the server from exactly those arguments,
on a real MuSiQue task graded by the benchmark (`ts/test/lift-rust-host.test.ts`).

`python3 evals/experiments/engine/make_hosts.py` registers `engine-host-1-{research,coding}-{claude-code,codex}`:

| Experiment | Arms | Confirmatory |
|---|---|---|
| Claude Code | Haiku and Sonnet: alone, TypeScript HarnessKit, Rust engine; Opus alone (the ceiling) | Haiku + Rust engine vs. Haiku alone |
| Codex | the registered Codex model: alone, TypeScript HarnessKit, Rust engine | Rust engine vs. Codex alone |

20 MuSiQue questions (fresh) and 12 ClassEval tasks (drawn from the whole set), one trial each:
pilots that show whether the agents use the engine, what it costs and whether accuracy moves.
Run one smoke trial per arm first (`lift run <experiment> --limit 1`): the real CLIs have not
been run against the server.

