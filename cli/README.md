# harnesskit CLI

`harnesskit` copies source-owned agent-harness components into your project, the way shadcn/ui copies components: you own the code, and `diff` shows how your copy has drifted from the registry. It also runs harnesses with live progress, and inspects, replays and resumes their journaled runs.

```text
$ harnesskit init --yes
$ harnesskit add coding-harness
$ harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
$ harnesskit runs ls
```

Written in TypeScript (ADR-013 in `docs/design/00-overview.md`). It runs on Node's built-in type stripping, uses only `node:` modules (`util.parseArgs`, `readline`, hand-rolled ANSI and spinner), and its npm dependencies (`@anthropic-ai/sdk`, `openai`, `@google/genai`) are each loaded only for live runs on that provider. OpenAI-compatible endpoints use plain `fetch`.

## Install

**Today: from a checkout.** The repository is private and nothing is published or hosted.

```bash
git clone <harnesskit repo> && cd harnesskit
(cd ts && pnpm install) && (cd cli && pnpm install)   # cli/ only needs its dev deps for typecheck/tests
node cli/src/index.ts --help                          # run directly, no build step
# or put it on PATH:
cd cli && pnpm link --global    # then: harnesskit --help
```

Requires Node 22.18+ (Node 24 recommended). Code context and project memory run in a native engine (`hk-engine`, Rust): from a checkout it is built on first use when `cargo` is installed (about a minute, once per change to the Rust sources), or ahead of time with `make engine`; `harnesskit doctor` checks it. Elsewhere, set `HK_ENGINE_BIN` or put `hk-engine` on PATH (prebuilt platform packages are produced by `.github/workflows/engine-release.yml`). A linked install resolves to the checkout's real path, outside `node_modules`, so Node strips the TypeScript directly. When the CLI runs from a checkout, the default registry is that checkout's `registry/`, so `harnesskit add` works from any project directory.

**Once published:** `npx harnesskit@latest init`, or `npm i -D harnesskit`. The package ships compiled JS (see [Publishing](#publishing)). There is no hosted registry yet, so a published CLI needs `--registry <path|url>`, `"registry"` in `harnesskit.json`, or `HARNESSKIT_REGISTRY`.

## Commands

Every command takes `--help`, which lists its options and examples. `harnesskit help --json` describes every command, flag, argument, example and exit code in a stable schema (`harnesskit-cli-help/1`); the docs site generates its CLI reference from it.

### Global options

| Flag | Meaning |
|---|---|
| `-h, --help` | Help for the command |
| `-v, --version` | Print the version |
| `--cwd <dir>` | Run as if started in `<dir>` |
| `--json` | Machine-readable output on stdout; no colours, spinners or prompts. Errors become `{"ok": false, "error": {code, message, hint, exitCode}}` |
| `-y, --yes` | Accept defaults, skip prompts |
| `-s, --silent` | Only errors (and `--json` output) |
| `--debug` | Stack traces for errors (otherwise: message + `hint:` line only) |
| `--no-color` | No colours (also `NO_COLOR=1`; `FORCE_COLOR=1` forces them) |

Spinners need a TTY on stderr and are off under `CI`. Prompts need a TTY and are off under `CI`, `--json` and `--yes`. In those cases every prompt takes its default.

### `init`

Creates `harnesskit.json`. Interactive, with defaults (install dir, registry, models); `--yes` skips the prompts. It warns if `package.json` is not `"type": "module"`, or if `tsconfig.json` will reject `.ts` import specifiers.

```bash
harnesskit init                     # answer a few questions; Enter takes each default
harnesskit init --yes --dir src/agents --registry ~/code/harnesskit/registry
harnesskit init --yes --force --model anthropic:claude-sonnet-5-5
```

Flags: `--dir`, `--registry`, `--language ts`, `--model`, `--reviewer`, `--worker`, `--force`.

#### `init --agent`: use a harness from the agent you already have

`init --agent <host>` connects the repository to an agent host instead (host mode, `docs/design/14-agent-agnostic.md` §5). The host keeps driving; HarnessKit supplies the phases, guards and gates through its MCP server and a pre-tool hook.

```bash
harnesskit init --agent claude-code,codex --harness coding   # or repeat --agent
harnesskit init --agent auto --dry-run                       # every detected host, as unified diffs
harnesskit init --agent cursor --remove                      # take out exactly what was added
```

Hosts: `claude-code`, `codex`, `cursor` (alias `grok-build`), `copilot`, `antigravity`, `devin` (alias `windsurf`); `auto` = detected (binary on PATH, home config dir, project dir or macOS app), `all` = every host.

| Host | MCP server entry | Pre-tool hook | Skills |
|---|---|---|---|
| claude-code | `.mcp.json` → `mcpServers.harnesskit` and `mcpServers.harnesskit-engine` (`--root ${CLAUDE_PROJECT_DIR:-.}`) | `.claude/settings.json` `PreToolUse`, matcher `Edit\|Write\|MultiEdit\|NotebookEdit\|Bash` | `.claude/skills/` |
| codex | `.codex/config.toml` → `[mcp_servers.harnesskit]` and `[mcp_servers.harnesskit-engine]` | `.codex/hooks.json` `PreToolUse`, matcher `Bash\|apply_patch\|Edit\|Write` | `.agents/skills/` |
| cursor | `.cursor/mcp.json` (`--root ${workspaceFolder}`) | `.cursor/hooks.json` `preToolUse` + `beforeShellExecution` | `.agents/skills/` |
| copilot | `.github/mcp.json` (`"type": "local"`) | `.github/hooks/harnesskit.json` `preToolUse` | `.agents/skills/` |
| antigravity | `.agents/mcp_config.json` | `.agents/hooks.json` → `harnesskit-guard` | `.agents/skills/` |
| devin | `.devin/mcp_config.json` | `.devin/hooks.v1.json` `PreToolUse` | `.agents/skills/` |

Every host also gets a managed block in `AGENTS.md` (between `<!-- harnesskit:begin v1 -->` and `<!-- harnesskit:end -->`) naming the harnesses and the rule that a run is done only when it `succeeded`. For Claude Code, `CLAUDE.md` gets an `@AGENTS.md` import in a managed block (created only when Claude Code is older than 2.1.277 or its version is unknown; an existing `@AGENTS.md` import is left as is). Skills are copied from the checkout's `skills/<harness>/` and `skills/shared/` into `harnesskit-<skill>/` folders, without `evals/`.

Each host gets two MCP servers: `harnesskit` runs `harnesskit serve --stdio` (the harness: `hk_open`, `hk_submit`, …) and `harnesskit-engine` runs `harnesskit engine mcp` (code context and project memory: `context_pack`, `code_locate`, `code_map`, `code_symbol`, `code_expand`, `code_slice`, `memory_search`, `memory_remember`, `memory_timeline`, `memory_feedback`). The hook runs `harnesskit hook pre-tool --host <id>`. They start through `npx --no-install harnesskit` when `package.json` lists harnesskit; when the CLI itself runs from a checkout, through that checkout (`node /path/to/cli/src/index.ts`); otherwise `npx -y harnesskit@<version>`. `--launcher "<cmd>"` overrides.

Merging: TOML keeps every other table and comment byte for byte; JSON keeps every other key in order and the file's indentation (it is re-serialized, so hand-wrapped arrays are reflowed); a file that does not parse, or JSON with comments, is never rewritten: `init` stops and prints the entry to add by hand. Re-running is idempotent. `--remove` deletes only HarnessKit's keys, blocks and `harnesskit-*` skill folders, keeps `AGENTS.md` and `.agents/skills/` while another configured host still uses them, and deletes files and directories it leaves empty. `--json` reports `{hosts, harnesses, launcher, changes: [{path, action}], notes}`.

Flags: `--agent`, `--harness`, `--remove`, `--dry-run`, `--launcher`.

### `add <item...>`

Copies each item and its transitive `registryDependencies` into the install dir. Relative imports are rewritten to the copied locations (e.g. `recipes/coding/index.ts` → `harness/coding/recipe.ts`, with `../../core/jcs.ts` → `../core/jcs.ts`), so the tree compiles standalone. Files you have modified are kept unless you pass `--overwrite` or confirm the prompt. Files identical to the registry are skipped.

```bash
harnesskit add coding-harness                   # + 13 dependencies, 64 files
harnesskit add coding-harness --dry-run         # show the plan, write nothing
harnesskit add anthropic-adapter --install      # also runs: pnpm add @anthropic-ai/sdk@^1.17.0
harnesskit add triage-harness --path src/agents --overwrite
harnesskit add research-harness --json
```

Prints the npm packages your `package.json` is missing as a ready-to-run command for the detected package manager: lockfile first (pnpm, yarn, bun, npm), then `npm_config_user_agent`, then npm. `--install` runs it. Without a `harnesskit.json`, `add` offers to create one (`--yes` creates it).

### `skills lint [dir] [--strict] [--json]`

Lints a skill pack (`./skills` by default) with the rules in `ts/src/skills/lint.ts`: name and description, a `Done when:` completion criterion on every numbered step, references that exist, well-formed `metadata.harnesskit` (phase, gates, guards, wire-safe tool names), eval cases and ablation sections, and a named `hk_*` tool for gated steps. Exit 0 clean or warnings only, 1 errors (or warnings with `--strict`), 2 the pack could not be read.

### `list`, `search <query...>`, `view <item>`

```bash
harnesskit list                      # grouped by type, with status
harnesskit list --type harness --json
harnesskit search replay             # name > title > type > description matches; all words must match
harnesskit view multi-agent-harness  # files (as they would be installed), deps, full closure, docs
harnesskit view jcs --files          # print the files as they would be copied
```

### `diff [item]`

Unified diff between your copied files and the registry versions (after import rewriting), like `shadcn diff`. Registry lines are `-` and your lines are `+`. With no item it checks every item that has files in the install dir.

```bash
harnesskit diff
harnesskit diff coding-harness
harnesskit diff --exit-code     # exit 1 on any drift (CI)
harnesskit diff --json          # {installDir, changed, items: [{item, files: [{target, status, diff}]}]}
```

### `run <coding|triage|research|multi>`

Runs a harness in-process and renders its journal live. Flags and exit codes match `ts/src/cli.ts`.

```bash
harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
harnesskit run coding --task-file task.md --no-commit --profile elite
harnesskit run coding --task "..." --cassette fix.cassette --cassette-mode record   # record model I/O
harnesskit run coding --task "..." --cassette fix.cassette --cassette-mode replay   # offline, no API key
harnesskit run coding --task "..." --model openai:gpt-6.2-sol --reviewer gemini:gemini-4-hydrogen
harnesskit run coding --task "..." --model openai-compatible:ollama/qwen3:8b --reviewer openai-compatible:ollama/qwen3:8b
harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json
harnesskit run research --question "..." --sources corpus.json     # writes report.md into the run dir
harnesskit run research --question "..."                         # live web search (a search API key)
harnesskit run multi --repo . --goal "add CSV and JSON exporters"
```

| Flag | Harness | Meaning |
|---|---|---|
| `--repo <dir>` | all | Repository (research: working dir). Default `.` |
| `--task`, `--task-file` | coding | The task |
| `--issue`, `--tracker`, `--observability` | triage | Issue JSON, local tracker JSON, observability fixture |
| `--question`, `--sources` | research | Question, and a source corpus. Without `--sources`: live web search (needs `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY` or `SEARXNG_URL`; provider order from `search.order`) |
| `--goal` | multi | Goal to decompose |
| `--model`, `--reviewer`, `--worker` | all | Model refs (see [Models and providers](#models-and-providers)); default from `harnesskit.json`, else opus/sonnet/haiku 5.5 |
| `--profile fast\|standard\|elite` | all | Default `standard` |
| `--run-id <id>` | all | Re-running with the same id resumes from the journal |
| `--cassette <file>`, `--cassette-mode live\|record\|replay` | all | Record or replay model I/O. All roles share one cassette |
| `--no-commit` | coding | Leave the change uncommitted |
| `--image <image>` | coding, triage | Run commands in the container sandbox with this image (overrides `"environment"` in `harnesskit.json`) |
| `--verbose` | all | Also show model text, case-file updates and every activity |

**Environment.** HarnessKit detects environments; it does not manage them (ADR-015). Every run writes `.harness/runs/<id>/env.json` (the environment fingerprint) at start and records its hash as `env_hash` in `run.started`; the live log shows it as `env <hash>`. By default commands run locally in the hermetic sandbox, with whatever toolchains the machine has. To isolate the coding and triage harnesses, point `harnesskit.json` at an image you already have: `"environment": "docker"` with `"image"`, or `"environment": "devcontainer"` to reuse the `image` of `.devcontainer/devcontainer.json`. HarnessKit never builds images: a devcontainer that builds its image (`build` / `dockerFile`) is rejected with a message asking you to build it and set `"image"`. The multi and research harnesses always run locally.

The CLI checks inputs before anything is journaled: a missing `--task`, a missing API key for any role's provider on a live run, an unknown provider or OpenAI-compatible profile, or `--repo` that is not a git repository (coding and multi).

### Models and providers

Every role takes a model ref `<provider>:<model-id>`. Both CLIs resolve refs through one registry, `adapterFor` in `ts/src/adapters/index.ts`.

| Ref | API | Key (env var) |
|---|---|---|
| `anthropic:<model>` | Anthropic Messages API | `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) |
| `openai:<model>` | OpenAI Responses API, stateless (`store: false`) | `OPENAI_API_KEY` |
| `gemini:<model>` (alias `google:`) | Gemini API `generateContent` | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) |
| `openai-compatible:<profile>/<model>` | Chat Completions at the profile's `baseURL` | The profile's `apiKeyEnv` (none for local endpoints) |

The model id is everything after the first `:` (for compatible refs, after the first `/`), so `openai-compatible:ollama/llama3.1:8b` and `openai-compatible:openrouter/openai/gpt-6.2-sol` both work. Roles may mix providers; one cassette records all of them.

Built-in OpenAI-compatible profiles: `openrouter` (`OPENROUTER_API_KEY`), `deepseek` (`DEEPSEEK_API_KEY`), `groq` (`GROQ_API_KEY`), `together` (`TOGETHER_API_KEY`), `ollama` (`localhost:11434`, no key), `vllm` (`localhost:8000`, optional `VLLM_API_KEY`), `lmstudio` (`localhost:1234`, no key). Override one or add your own under `openaiCompatible` in `harnesskit.json`. Each profile records what the endpoint can do, and the adapter degrades honestly: a model marked `"tools": false` fails on its first step instead of looping; `"parallelToolCalls": false` sends `parallel_tool_calls: false`; responses stream only when `"stream"` and `"streamingUsage"` are both true, so usage is always real; `reasoningField` / `reasoningEcho` capture provider reasoning (DeepSeek `reasoning_content`, OpenRouter `reasoning_details`) and send it back only to the same profile and model.

Every adapter echoes provider-bound reasoning (opaque parts and sidecars) only to the model that produced it. A model can only change between loops at a turn boundary: a loop whose history ends with unanswered tool calls refuses to start (`PendingToolCallsError`).

The OpenAI, Gemini and OpenAI-compatible adapters are unit-tested offline but **not yet live-verified**. The live smoke tests run with `HARNESSKIT_LIVE=1 node --test test/live-adapters.test.ts` in `ts/`.

The live log (sample from a cassette replay, `NO_COLOR`):

```text
▲ HarnessKit · Coding Agent
  run       coding-5a49eb0f45a3
  repo      .
  task      add(2, 3) returns -1 instead of 5. Fix it.
  models    main anthropic:claude-opus-5-5 · reviewer anthropic:claude-sonnet-5-5
  cassette  fix.cassette (replay)

   0.0s  ▲ run started coding 0.1.0 · profile standard · sandbox local
   0.0s  ● intake
   0.0s    › code_search  "export function add" ✓
   0.1s    › submit_intake ✓
   0.1s  ✓ intake · 2 steps · 76ms
   0.3s    › bootstrap.baseline
   0.3s  ● specify
   0.4s    › code_create  src/hack.js ✗ denied: In the specify phase you may only create or edit test files…
   0.4s    › code_create  test/add.test.js ✓
   0.4s    › submit_spec ✓
   0.4s  ✓ specify · 4 steps · 148ms
   0.6s  ✓ gate spec passed · exit 1,1
   …
   1.1s  ✓ gate implementation passed · spec 0 · full 0 · lint 0
   1.4s    › commit f744e5e
   1.4s    › commit aa6ff8b

✓ Succeeded in 1.5s · 5 phases · 14 steps · 14 tool calls · 1.7k tokens

  run dir  .harness/runs/coding-5a49eb0f45a3
  journal  .harness/runs/coding-5a49eb0f45a3/journal.jsonl
  commits  f744e5e test: reproduce add() subtracts instead of adding
           aa6ff8b fix: add() subtracts instead of adding
```

On a TTY, a spinner line on stderr shows the current step (`implement · step 3 · thinking 12.4s`). Ctrl-C prints a resume hint and exits 130. `--json` prints one summary object: `outcome`, `exitCode`, `runId`, `runDir`, `stats`, plus `commits`, `decision`, `report` or `integrationBranch` depending on the harness.

How it works: the harness runs in-process (the CLI imports `ts/src/harnesses/*` directly), and the CLI polls the run's `journal.jsonl` every 100 ms and feeds new events to the renderer. Before starting, it writes `invocation.json` to the run dir so `runs resume` can repeat the run exactly.

### `runs ls | show <id> | replay <id> | resume <id>`

Everything is derived from `.harness/runs/<id>/journal.jsonl`. `<id>` can be a unique prefix or a path to the run dir. Use `--cwd <repo>` for runs in another project.

```bash
harnesskit runs                         # = runs ls
harnesskit runs ls --status incomplete --json
harnesskit runs show coding-5a          # header + timeline; activity/model.request/case events hidden (--all)
harnesskit runs show coding-5a --type tool
harnesskit runs show research-1a --plan   # multi and research: the plan DAG with status, timing, critical path
harnesskit runs show multi-7c --plan --json   # planToJson: the view model for a trace viewer
harnesskit runs replay coding-5a        # re-render the live log; nothing re-executes
harnesskit runs replay coding-5a --speed 4
harnesskit runs resume coding-5a        # after a crash (exit 75) or Ctrl-C
```

`--plan` draws a multi or research run's plan with orchestrate's `renderPlan`, from the run's case file (`case.json`, else the journal's `case.updated` events) through the recipe's `planOf(case)`. A multi run shows its task DAG once the decomposition is accepted; a research run shows scope → plan → one map node per wave → gap analysis → write, as far as it got. `--plan --json` prints `planToJson` (nodes with lane, status, timing, cost and critical flag, edges, totals). Other harnesses have no plan: the command says so and exits 1 (`no_plan`).

```text
$ harnesskit runs show research-1a2b --plan
research-1a2b  ✓ success
  harness  research · 0.2.0 · profile standard
  started  2026-12-06 10:00:00 UTC · 3m 12s
  …
╭─ research ───────────────────────────────────────────── succeeded · 5/5 ─╮
│ How fast is the ingest service after the 3.0 release?                    │
╰──────────────────────────────────────────────────────────────────────────╯
      NODE   KIND     ROLE    STEP                   TIME  COST
 ✔   ▸scope  task     main    research.scope
 ✔   ▸plan   task     main    research.plan
 ✔   ▸w1     map 2/2  worker  research.sub_question
 ├─╮
 │ ✔ ▸gaps1  task     main    research.gaps
 ├─╯
 ✔   ▸write  join     main    research.write
 ──────────────────────────────────────────────────────────────────────────
  ✔ 5 done
  ▸ critical path  scope → plan → w1 → gaps1 → write
```

Statuses:

| Status | Meaning |
|---|---|
| `success` / `failed` | `run.finished` journaled |
| `suspended` | `run.suspended`: an external side effect with an unknown outcome. Approval signals are not built, so resuming will suspend again |
| `errored` | The harness threw (e.g. an API error). The failure is journaled as `activity.failed`, so a resume would replay it. Start a fresh run instead |
| `incomplete` | The journal just stops (crash, kill, Ctrl-C, or still running). Resumable when `invocation.json` exists |

`runs resume` re-runs the saved invocation with the same run id. Journaled steps are replayed, not re-executed. Runs started by `ts/src/cli.ts` or by code have no `invocation.json`; re-run the original command with `--run-id <id>` instead.

### `memory review | approve <id> | reject <id> | consolidate | calibrate [file]`

Human review of the project's memory (`docs/design/21-memory-engine.md`, `ts/src/memory/`). Memory lives in SQLite at `.harness/memory/memory.db`: an `ops` table (every change, in order) and an `items` table (the current state of each memory). Agents never write memory directly: they propose, and the engine's write gate decides. A note an agent proposes waits until a second independent run proposes the same note or a person approves it; content from an untrusted source (an issue body, a web page) or that looks like an injection is quarantined until a person approves it; secrets are rejected.

```bash
harnesskit memory                      # = memory review
harnesskit memory review --json        # {root, items: [{id, kind, state, title, body?, harness?, provenance, reasons, created}]}
harnesskit memory approve m3f2a9c1d    # serve it from now on (the reason is recorded)
harnesskit memory approve m3f2 --note "checked against the migration docs"
harnesskit memory reject m81be         # retire it (kept in history, never served)
harnesskit memory consolidate          # promote, expire, retire harmful procedures, re-anchor, report stale notes
harnesskit memory calibrate evals/gates/results/modal-round.json   # import replayed gate precision
harnesskit memory calibrate            # show precision per harness, gate and rejection kind
sqlite3 .harness/memory/memory.db "select kind, status, text from items order by seq desc limit 20"
```

- `review` lists pending proposals, then quarantined items, oldest first: id, kind (`note`, `bullet` for a playbook procedure, or another memory kind), state, title and body, every provenance entry (source, run id, `untrusted`, evidence) and the gate's reasons.
- `approve <id>` makes the item active; `reject <id>` retires it. Both record the decision in the change log.
- Ids accept a unique prefix. An unknown or ambiguous id exits 1 with the ids to choose from (`harnesskit memory review`).
- `consolidate` runs the engine's consolidation (no model) and prints its report: promoted, expired, harmful procedures retired, items re-anchored to code that moved, stale notes with their changed anchors, and what is still pending or quarantined. `--json` prints the `ConsolidationReport`.
- Several processes (harness runs, the CLI, host agents) can use the same memory at once: SQLite serializes writes, and each engine picks up the others' writes before answering.
- `calibrate <replay.json>` imports labelled gate precision from `python3 evals/gates/replay.py --out <file>` (`docs/design/22-gate-policy.md`). Each row is a gate and rejection kind, with how many of its rejections were of work that was right. `calibrate` alone prints each harness's calibration. A (gate, kind) with at least 8 rejections and under 50% precision is marked `advisory`: runs then journal its failures without blocking or retrying. `--harness <name>` imports every row for that harness, or shows only it.

### `engine status | mcp | index`

The native engine behind code context and project memory (`docs/design/20-context-engine.md`, `docs/design/21-memory-engine.md`).

```bash
harnesskit engine                      # = engine status: binary, version, memory and code index of this project
harnesskit engine status --json
harnesskit engine mcp --root .         # the MCP server a host's harnesskit-engine entry starts
harnesskit engine index                # build or refresh the code index now (otherwise built on the first query)
```

The binary is found in this order: `HK_ENGINE_BIN`; the platform package `@harnesskit/engine-<platform>-<arch>`; inside a HarnessKit checkout, `rust/target/release/hk-engine`, rebuilt when missing or older than the Rust sources (`HK_ENGINE_AUTOBUILD=0` turns that off); `hk-engine` on PATH.

### `repro run <capsule>`

Re-runs a Bug Triage repro capsule (`.harness/capsules/<id>/capsule.json`, written by `run triage` when it reproduces an issue). The capsule records the command, the failure signature, the recorded exit codes and the environment fingerprint it reproduced in (`env`).

1. The recorded fingerprint is diffed against the current environment, and the drift is printed before anything runs.
2. The command runs N times from the project root in the sandbox: the hermetic local sandbox, or the container driver `harnesskit.json` or `--image` selects.
3. The result gets a verdict:

| Verdict | Meaning | Exit |
|---|---|---|
| `reproduces` | Every run failed with the recorded signature | 0 |
| `fixed` | It no longer reproduces, and only the code drifted (commit or uncommitted changes) | 1 |
| `env-drift` | It no longer reproduces, but the toolchain, dependencies or platform drifted too, so the change cannot be credited to the code | 1 |
| `flaky` | Some runs reproduced; or none did although neither code nor environment drifted | 1 |

`--at-recorded` checks out the capsule's recorded commit in a temporary `git worktree` (removed afterwards, also on Ctrl-C), copies the capsule into it and runs there. Code drift disappears, so what remains is environment drift. Dependencies are not installed in the worktree; that stays your environment's job. Capsules from before environment fingerprints still run; their drift is reported as unknown and a capsule that stops reproducing is reported as `fixed` with that caveat.

```bash
harnesskit repro run 42
harnesskit repro run 42 --at-recorded               # at the recorded commit, in a temporary worktree
harnesskit repro run .harness/capsules/42 --runs 5 --json
harnesskit repro run 42 --image node:24-alpine     # container sandbox: no network, read-only root
```

```text
▲ HarnessKit · repro capsule #42
  command   node .harness/capsules/42/repro.mjs
  expects   non-zero exit with "Cannot read properties of undefined"
  recorded  3/3 failing · exit 1,1,1 · local sandbox · env b468a7d06a7a
  sandbox   local (hermetic env, host toolchains)
  tree      current working tree

▲ Environment drift since the capsule was recorded (3)
  code       commit 3a17912 → 3b2d0b9
  toolchain  node 22.11.0 → 24.10.0
  deps       pnpm-lock.yaml changed

  ✓ run 1  exit 0 · signature missing · 23ms
  ✓ run 2  exit 0 · signature missing · 23ms
  ✓ run 3  exit 0 · signature missing · 24ms

▲ Environment drift: no longer reproduces (0/3), but the toolchain and deps drifted too, so the change cannot be credited to the code.
  hint: Separate the two with harnesskit repro run 42 --at-recorded, and restore the recorded toolchain to confirm a fix.
```

`--json` returns `{capsule, issue, command, expected_signature, recorded: {runs, fail_rate, env_hash, commit}, environment: {driver, image, source, env_hash}, drift: [{severity, key, from, to, message}] | null, driftSummary, atRecorded: {commit, worktree} | null, verdict, matchesRecording, reproducing, results}`.

### `env show` · `env diff <from> [to]`

HarnessKit detects environments; it does not manage them. `env show` (the default) fingerprints the environment harness commands run in: OS, arch and kernel; node, python, go, rust and java versions on PATH; package managers; the sha256 of every lockfile; declared versions (`.nvmrc`, `.node-version`, `package.json` `engines` / `packageManager`, `.python-version`, `rust-toolchain(.toml)`, `.tool-versions`, `go.mod`); devcontainer / Dockerfile presence; the commit and a hash of uncommitted changes; TZ and locale; and the sandbox driver. The env hash is the sha256 of the fingerprint's canonical JSON. Capabilities (exec, git, writable `.harness/`, Docker, network enforcement) are shown but not hashed. The probe is offline and takes well under a second.

`env diff` compares two fingerprints. Each side is a run id (or unique prefix; its `env.json`), a capsule id (its `capsule.json` `env`), or a path to an `env.json` / `capsule.json`. With one side it compares against the current environment. Drifts are classed `code`, `toolchain`, `deps` or `platform`. `--exit-code` exits 1 on any drift.

```bash
harnesskit env show
harnesskit env show --json                       # {env_hash, fingerprint, capabilities, probed_at, duration_ms, environment}
harnesskit env diff coding-1a2b3c                # what changed since that run started
harnesskit env diff 42 --json                    # {from, to, identical, summary, drifts}
harnesskit env diff coding-1a2b3c coding-4d5e6f --exit-code
```

```text
▲ harnesskit env · . · probed in 301ms

  env hash      3695a538a5774f2addd7aa1d2c50972c1e82bc37c4205b1e605552c5a20dcf53
  driver        local (hermetic env, host toolchains)
  platform      darwin · arm64 · kernel 25.6.0
  runtimes      node 24.10.0 · python 3.14.6 · go 1.24.4 · rust 1.93.1 · java 21.0.9
  pkg managers  npm 11.6.1 · pnpm 10.12.1 · yarn 1.22.22 · bun 1.2.17 · pip 26.1.2 · uv 0.11.28 · cargo 1.93.1
  lockfiles     pnpm-lock.yaml e0d894a51db8
  declared      package.json#engines.node >=22.18
  definitions   no devcontainer.json or Dockerfile
  git           a6252c66dcec clean
  locale        TZ UTC · LANG C.UTF-8
  capabilities  ✓ exec  ·  ✓ git 2.50.0  ·  ✓ .harness/ writable  ·  ○ docker not reachable  ·  network unrestricted
```

### `eval ...`

Passthrough to the evals CLI in the checkout: `node ts/src/evals/cli.ts list|run <suite> [--model m] [--sanity oracle|null] [--trials N] [--json]|components|report|export`. It exits with that CLI's exit code. If the file is missing, it says so and exits 1.

### `serve [--stdio | --http <port>]`

The HarnessKit MCP server that agent hosts start (`init --agent` writes the entry). It serves six tools over the kernel's durable `HarnessSession`s in `<root>/.harness/runs/<run_id>/`:

| Tool | Does |
|---|---|
| `hk_open(harness, input, run_id?)` | Starts a run (or resumes `run_id`) and returns the first phase: instructions, brief, tool schemas, submission schema. Writes `.harness/active.json` (run id, harness, phase) for the hook |
| `hk_status(run_id, detail?)` | About 1K tokens: state, phase, brief, allowed tools, what completes the phase (fields and gates), last gate feedback, compact case file. What a host calls after compaction. `detail: "full"` adds instructions and schemas |
| `hk_call_tool(run_id, tool, args, request_id)` | Runs one of the phase's tools; guards apply; journaled |
| `hk_submit(run_id, payload, request_id)` | Validates, runs the phase's gates server-side, advances (returning the next phase) or returns the feedback as a tool error |
| `hk_verify(run_id)` | Integrity checks now (e.g. protected tests unchanged) |
| `hk_finish(run_id, request_id)` | Returns the outcome; an active run ends as abandoned |

Retrying a `request_id` returns the recorded result without running anything again; reusing one for a different request is an error that says so. Errors are MCP tool errors (`isError: true`) whose text names the fix. The server keeps nothing that matters in memory: after a restart, any tool call reopens the run from its journal. Served harnesses: `coding`, `triage` (GitHub Issues through `GITHUB_TOKEN` or `gh`, repository from `github.repo` or the origin remote; else `.harness/issues.json`), `research` (web search in `search.order`; with no search key the host searches and hands results in with `sources_add`) and `multi`.

`serve` reads `harnesskit.json` once at start, through the same schema as the rest of the CLI, and passes `models`, `openaiCompatible`, `github.repo` and `search.order` to the harnesses' resource factories. Without the file the server reads its defaults on each open. An invalid file is reported on stderr and not passed on; restart the server after editing it.

```bash
harnesskit serve --stdio                        # what hosts run (the default)
harnesskit serve --http 8765                    # Streamable HTTP at http://127.0.0.1:8765/mcp, stateless
HARNESSKIT_MCP_TOKEN=… harnesskit serve --http 8765 --host 0.0.0.0
```

`--root <dir>` names the repository (default: the working directory; an unexpanded `${…}` falls back to it). HTTP binds to 127.0.0.1 and rejects foreign `Host` headers; any other bind address requires `HARNESSKIT_MCP_TOKEN`, and once set the token is required as `Authorization: Bearer …` on every request.

### `hook pre-tool --host <id>`

What a host's pre-tool hook runs. It reads the host's payload on stdin, normalizes it to the harness's tool calls (an Edit/Write/patch is `code_edit`, a shell call is `shell_run`), finds the active run from `.harness/active.json`, folds its journal read-only and asks the current phase's guards. Nothing is run or journaled. It also denies writes in read-only phases, commands that bypass hooks or rewrite history, and changes to HarnessKit or host config (`.harness/`, `.mcp.json`, `.claude/settings*.json`, `.codex/`, `.cursor/{mcp,hooks}.json`, `.agents/{mcp_config,hooks}.json`, `.github/hooks/`, `.devin/`, …).

| Host | Deny answer |
|---|---|
| claude-code | exit 0, `{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": …}}` |
| codex | exit 2, reason on stderr |
| cursor | exit 0, `{"permission": "deny", "user_message": …, "agent_message": …}` |
| copilot | exit 0, `{"permissionDecision": "deny", "permissionDecisionReason": …}` |
| antigravity | exit 0, `{"decision": "deny", "reason": …}` |
| devin | exit 2, `{"decision": "block", "reason": …}` and the reason on stderr |

Allow, and "no active run", is no decision: exit 0 with no output. A Copilot-shaped (`toolName`/`toolArgs`) or Cursor-shaped (`preToolUse`) payload is answered in that host's format whatever `--host` says, since several hosts read Claude Code's hook file. If the hook itself fails (bad JSON, unreadable journal) it prints a warning and lets the call through: exit 1 (non-blocking for every host but Copilot), and exit 0 for Copilot, whose non-zero exits fail closed. The gates at `hk_submit` remain the guarantee.

### `conformance [ts|py|rs ...]`

Runs `python3 conformance/run.py` inside a HarnessKit checkout. Outside one, it explains that this is a repo-development command.

### `doctor`

Checks Node ≥ 22.18, git, pnpm/npm and the engine binary (required; found without building it), python3, uv, cargo and docker (optional), whether the API key for each provider your configured models use is set (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, or an OpenAI-compatible profile's `apiKeyEnv`; values are never printed), that `harnesskit.json` is valid, registry reachability, and that `.harness/` is writable. It then probes the environment harness commands run in (the same probe as `env show`) and prints an **Environment** section: the driver, its capabilities and the env hash. The `environment` check fails when the configured driver cannot work (a devcontainer that builds its own image, Docker unreachable for the container driver, or no shell). Exits 1 if a required check fails. `--json` returns `{ok, checks: [{id, label, status: ok|warn|fail|skip, required, detail, hint?}], environment: {driver, image, source, env_hash, capabilities, probed_ms, error}}`.

```text
▲ harnesskit doctor

  ✓ Node.js             24.10.0
  ✓ git                 2.50.0
  ✓ pnpm / npm          pnpm 10.12.1, npm 11.6.1
  ✓ python3             3.14.6 (optional)
  ✓ uv                  0.11.28 (optional)
  ✓ cargo               1.93.1 (optional)
  ▲ docker              28.3.3, daemon not reachable (optional)
                        Start Docker to use the container sandbox.
  ▲ ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN  not set for main, reviewer, worker (optional)
                        Needed for live runs; cassette replays run offline without it.
  ✓ harnesskit.json     valid · installDir harness/ (optional)
  ✓ registry            28 items · ../harnesskit/registry (local checkout) (optional)
  ✓ .harness/ writable  will be created on first run
  ✓ environment         local · network unrestricted · env 3695a538a577

Environment  (detected, not managed: harnesskit env show for the full fingerprint)
    driver        local (default)
    capabilities  ✓ exec  ·  ✓ git 2.50.0  ·  ✓ .harness/ writable  ·  ○ docker not reachable  ·  network unrestricted
    env hash      3695a538a5774f2addd7aa1d2c50972c1e82bc37c4205b1e605552c5a20dcf53 (409ms)

✓ Ready. Warnings are optional.
```

### `help [command...]`

`harnesskit help add`, `harnesskit help runs show`, `harnesskit help --json`.

## `harnesskit.json`

```json
{
  "version": 1,
  "language": "ts",
  "installDir": "harness",
  "registry": null,
  "models": {
    "main": "anthropic:claude-opus-5-5",
    "reviewer": "anthropic:claude-sonnet-5-5",
    "worker": "anthropic:claude-haiku-5-5"
  }
}
```

| Key | Type | Meaning |
|---|---|---|
| `version` | `1` | Config schema version |
| `language` | `"ts"` | Target language. Python and Rust registries are not built yet |
| `installDir` | string | Where `add` copies items, relative to this file. Must stay inside the project |
| `registry` | string \| null | Registry path (relative to this file) or `http(s)` URL. `null` falls through to `HARNESSKIT_REGISTRY`, then the local checkout |
| `models.main` / `.reviewer` / `.worker` | `<provider>:<model-id>` | Defaults for `run` |
| `environment` (optional) | `"local"` \| `"docker"` \| `"devcontainer"` | Where `run` (coding, triage) and `repro run` execute commands. `local` (default): the hermetic local sandbox. `docker`: the container sandbox with `image`. `devcontainer`: the container sandbox with the `image` from `.devcontainer/devcontainer.json`. HarnessKit never builds images |
| `image` (optional) | string | OCI image for `docker` (required), or the image you built from a devcontainer that builds its own |
| `github` (optional) | `{ "repo": "owner/name" }` | The GitHub repository the triage harness reads and labels issues in (host mode), when the origin remote is not it. Credentials stay in `GITHUB_TOKEN` / `GH_TOKEN` or the `gh` CLI |
| `search` (optional) | `{ "order": ["brave", "tavily", "exa", "searxng"] }` | Web search providers to try, in order, for research (`run research` without `--sources`, and `serve`). Providers whose key is not set are skipped. Default: `HARNESSKIT_WEB_SEARCH` (comma-separated), else Brave, Tavily, Exa, SearXNG |
| `openaiCompatible` (optional) | object | OpenAI-compatible profiles by name, for `openai-compatible:<profile>/<model>` refs. Each entry overrides a built-in profile or defines a new one (`baseURL` required). Fields: `baseURL`, `apiKeyEnv` (env var name or `null`; never the key), `apiKeyOptional`, `tools`, `parallelToolCalls`, `streamingUsage`, `stream`, `reasoningField` (`reasoning_content` \| `reasoning_details` \| `reasoning` \| `null`), `reasoningEcho`, `effortLevels`, `headers`, `extraBody`, and `models` (per-model overrides of the flags) |

```json
"openaiCompatible": {
  "ollama": { "models": { "gemma3:4b": { "tools": false } } },
  "box": { "baseURL": "http://gpu-box:8000/v1", "apiKeyEnv": "BOX_API_KEY", "tools": true, "parallelToolCalls": true }
}
```

```json
"github": { "repo": "octo/widgets" },
"search": { "order": ["tavily", "brave"] }
```

Unknown keys are rejected. `doctor` validates the file.

Copied items are ES modules that import with `.ts` extensions. Your project needs `"type": "module"`, and either runs them with Node ≥ 22.18 directly or compiles with `allowImportingTsExtensions` (with `noEmit`) or `rewriteRelativeImportExtensions`. They also need `@types/node` for type-checking (`add` prints the install command).

## Registry

```text
registry/
├── registry.json            index: { schemaVersion: 1, name, description, sourceRoot: "../ts/src", items: [...] }
├── items/<name>.json        one manifest per item
├── schema/                  JSON Schemas for both
└── r/                       built output (gitignored): registry.json + <name>.json with inlined file contents
```

An item manifest:

```json
{
  "name": "coding-harness",
  "type": "harness",
  "title": "Coding Agent",
  "description": "Intake, bootstrap, spec-first tests, ...",
  "status": "experimental",
  "files": [{ "path": "harnesses/coding/index.ts", "target": "coding/index.ts" }],
  "dependencies": [],
  "devDependencies": ["@types/node@^24"],
  "registryDependencies": ["core-types", "jcs", "durable", "runtime", "sandbox", "env-probe", "code-tools", "kernel"],
  "docs": "docs/design/05-harnesses/coding-agent.md"
}
```

- `type`: `harness`, `primitive`, `adapter`, `tool` or `runtime`. `status`: `stable` or `experimental`.
- `files[].path` is relative to `sourceRoot` (the repo's `ts/src`); `files[].target` is relative to the user's install dir.
- `dependencies` / `devDependencies` are npm specs (`name` or `name@range`). `registryDependencies` are item names, resolved transitively.
- `docs` is a repo-relative design-doc path (no docs site is hosted yet).

Items (28):

- runtime: `core-types`, `jcs`, `durable`, `runtime`, `kernel`, `serve`;
- adapters: `anthropic-adapter`, `openai-adapter`, `openai-compatible-adapter`, `gemini-adapter`, `cassette-adapter`, `scripted-adapter`, `model-adapters` (`adapterFor`);
- platform packages (doc 16): `sandbox`, `env-probe`, `storage`, `code-tools`, `tools`, `context`, `memory`, `orchestrate`, `skills`, `verify`, `hosts`;
- harnesses: `coding-harness`, `triage-harness`, `research-harness`, `multi-agent-harness`.

A harness item ships its recipe next to the old entry point: `recipes/<name>/index.ts` becomes `<name>/recipe.ts`, the recipe's other files (`triage/github.ts`, `research/web.ts`, `research/sources.ts`, …) sit beside it, and `<name>/index.ts` re-exports the recipe. The kernel library (`kernel/library/`) and `common.ts` (the old `harness-common` item) ship inside `kernel`, because the library and the kernel import each other.

**Validate and build:**

```bash
node cli/scripts/build-registry.ts --check   # validate only
node cli/scripts/build-registry.ts           # validate, then write registry/r/
```

Validation fails when any of the following is true, and nothing is written:

- an index entry and its manifest disagree;
- a file is missing;
- a file is owned by two items, or two files share a target;
- a `registryDependency` is unknown, or the dependencies form a cycle;
- a relative import resolves outside the item's closure (the item plus its transitive dependencies);
- an npm import is not declared in the closure's `dependencies`;
- a `node:` import has no `@types/node` in the closure.

`registry/r/` is the form to serve over HTTP: point `--registry https://host/path/r` at it.

**Resolution order:** `--registry <path|url>`, then `harnesskit.json` `registry`, then `HARNESSKIT_REGISTRY`, then the default. The default is the checkout containing the current directory, else the checkout the CLI runs from. Outside any checkout there is no default, and the CLI errors with a hint to pass `--registry`. No hosted domain exists. A path may be a source registry (`registry/`) or a built one (`registry/r/`). A URL must point at a built one.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Failure: a run failed or errored, a required doctor check failed, a repro diverged, `diff --exit-code` found drift, or a file was missing |
| 2 | Usage error: unknown command or flag (with a "did you mean"), a missing argument, or an invalid value |
| 75 | A run crashed. Its journal is intact; `harnesskit runs resume <id>` |
| 76 | A run suspended on an external side effect with an unknown outcome |
| 130 | Interrupted (Ctrl-C). Runs remain resumable |

`eval` and `conformance` exit with the wrapped command's code.

## Environment

| Variable | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Required for live `anthropic:*` runs (also accepted: `ANTHROPIC_AUTH_TOKEN`). Never printed |
| `OPENAI_API_KEY` | Required for live `openai:*` runs. Never printed |
| `GEMINI_API_KEY` | Required for live `gemini:*` runs (also accepted: `GOOGLE_API_KEY`). Never printed |
| `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `TOGETHER_API_KEY`, `VLLM_API_KEY` | Keys for the built-in OpenAI-compatible profiles; custom profiles name their own with `apiKeyEnv`. Never printed |
| `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `SEARXNG_URL` | Web search for research (`run research` without `--sources`, and `serve`). Never printed |
| `HARNESSKIT_WEB_SEARCH` | Search provider order, comma-separated, when `harnesskit.json` has no `search.order` |
| `GITHUB_TOKEN` (or `GH_TOKEN`) | GitHub Issues for the triage harness in `serve` (else the `gh` CLI's login). Never printed |
| `HARNESSKIT_REGISTRY` | Registry path or URL (see resolution order) |
| `HARNESSKIT_MCP_TOKEN` | Bearer token for `serve --http`; required off loopback. Never printed |
| `HARNESSKIT_APP_DIRS` | Where `init --agent auto` looks for app bundles (default `/Applications`, `~/Applications` on macOS; empty turns it off) |
| `NO_COLOR`, `FORCE_COLOR` | Colour off / on |
| `CI` | No spinners, no prompts |

## Publishing

Node refuses to type-strip `.ts` files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so the npm package ships JavaScript:

- `pnpm build` (also `prepack`) runs `tsc -p tsconfig.build.json`. It emits `dist/` with `rewriteRelativeImportExtensions` (`.ts` → `.js` specifiers). The sources use only erasable syntax (no enums, no parameter properties), so the output is the same code with the types removed.
- `rootDir` is the repo root, so the `ts/src` modules the CLI imports are emitted next to it (`dist/cli/src`, `dist/ts/src`).
- `bin/harnesskit.js` runs `src/index.ts` when it is outside `node_modules` (checkout or link). Otherwise it runs `dist/cli/src/index.js`.
- Verified with `npm pack`, installed into a scratch project: the CLI runs from `node_modules`, and `add --registry <checkout>/registry` works.

Before publishing: remove `"private": true`, choose a license (the repo has none yet, so `"UNLICENSED"`), and decide where `registry/r/` is hosted, or ship it inside the package as an offline default.

## Development

```bash
cd cli
pnpm install
pnpm typecheck        # tsc --noEmit over src, test, scripts (and the ts/src files they import)
pnpm test             # node --test: parsing/help, init+add (+ tsc on the copied tree), diff, runs, run, doctor, repro, env, registry
```

The CLI imports `../ts/src` by relative path instead of going through a pnpm workspace. A workspace would move `ts/`'s lockfile to the repo root and add linking for no gain: inside the monorepo, relative imports run as-is under type stripping, and the publish build bundles them into `dist/`. `cli/` has its own `package.json` and lockfile for its dev tools (TypeScript, `@types/node`). Tests reuse `ts/node_modules` for TypeScript when type-checking copied trees, and drive harnesses offline with `PhaseScriptAdapter` and cassettes.

`ts/src/cli.ts` (the earlier minimal `run` entry) still works; this CLI supersedes it.
