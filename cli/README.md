# harnesskit CLI

`harnesskit` copies source-owned agent-harness components into your project, the way shadcn/ui copies components: you own the code, and `diff` shows how your copy has drifted from the registry. It also runs harnesses with live progress, and inspects, replays and resumes their journaled runs.

```text
$ harnesskit init --yes
$ harnesskit add coding-harness
$ harnesskit run coding --repo . --task "add(2, 3) returns -1; fix it"
$ harnesskit runs ls
```

Written in TypeScript (ADR-013 in `docs/design/00-overview.md`). It runs on Node's built-in type stripping, uses only `node:` modules (`util.parseArgs`, `readline`, hand-rolled ANSI and spinner), and its one npm dependency, `@anthropic-ai/sdk`, is loaded only for live `anthropic:*` runs.

## Install

**Today: from a checkout.** The repository is private and nothing is published or hosted.

```bash
git clone <harnesskit repo> && cd harnesskit
(cd ts && pnpm install) && (cd cli && pnpm install)   # cli/ only needs its dev deps for typecheck/tests
node cli/src/index.ts --help                          # run directly, no build step
# or put it on PATH:
cd cli && pnpm link --global    # then: harnesskit --help
```

Requires Node 22.18+ (Node 24 recommended). A linked install resolves to the checkout's real path, outside `node_modules`, so Node strips the TypeScript directly. When the CLI runs from a checkout, the default registry is that checkout's `registry/`, so `harnesskit add` works from any project directory.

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

### `add <item...>`

Copies each item and its transitive `registryDependencies` into the install dir. Relative imports are rewritten to the copied locations (e.g. `harnesses/coding/index.ts` → `harness/coding/index.ts`, with `../../core/jcs.ts` → `../core/jcs.ts`), so the tree compiles standalone. Files you have modified are kept unless you pass `--overwrite` or confirm the prompt. Files identical to the registry are skipped.

```bash
harnesskit add coding-harness                   # + 7 dependencies, 12 files
harnesskit add coding-harness --dry-run         # show the plan, write nothing
harnesskit add anthropic-adapter --install      # also runs: pnpm add @anthropic-ai/sdk@^1.17.0
harnesskit add triage-harness --path src/agents --overwrite
harnesskit add research-harness --json
```

Prints the npm packages your `package.json` is missing as a ready-to-run command for the detected package manager: lockfile first (pnpm, yarn, bun, npm), then `npm_config_user_agent`, then npm. `--install` runs it. Without a `harnesskit.json`, `add` offers to create one (`--yes` creates it).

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
harnesskit run triage --repo . --issue issue.json --tracker tracker.json --observability obs.json
harnesskit run research --question "..." --sources corpus.json     # writes report.md into the run dir
harnesskit run multi --repo . --goal "add CSV and JSON exporters"
```

| Flag | Harness | Meaning |
|---|---|---|
| `--repo <dir>` | all | Repository (research: working dir). Default `.` |
| `--task`, `--task-file` | coding | The task |
| `--issue`, `--tracker`, `--observability` | triage | Issue JSON, local tracker JSON, observability fixture |
| `--question`, `--sources` | research | Question and source corpus (live web search is not built) |
| `--goal` | multi | Goal to decompose |
| `--model`, `--reviewer`, `--worker` | all | Model refs; default from `harnesskit.json`, else opus/sonnet/haiku 5.5 |
| `--profile fast\|standard\|elite` | all | Default `standard` |
| `--run-id <id>` | all | Re-running with the same id resumes from the journal |
| `--cassette <file>`, `--cassette-mode live\|record\|replay` | all | Record or replay model I/O. All roles share one cassette |
| `--no-commit` | coding | Leave the change uncommitted |
| `--verbose` | all | Also show model text, case-file updates and every activity |

The CLI checks inputs before anything is journaled: a missing `--task`, a missing `ANTHROPIC_API_KEY` for live runs, an unknown provider (only `anthropic` has an adapter), or `--repo` that is not a git repository (coding and multi).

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
harnesskit runs replay coding-5a        # re-render the live log; nothing re-executes
harnesskit runs replay coding-5a --speed 4
harnesskit runs resume coding-5a        # after a crash (exit 75) or Ctrl-C
```

Statuses:

| Status | Meaning |
|---|---|
| `success` / `failed` | `run.finished` journaled |
| `suspended` | `run.suspended`: an external side effect with an unknown outcome. Approval signals are not built, so resuming will suspend again |
| `errored` | The harness threw (e.g. an API error). The failure is journaled as `activity.failed`, so a resume would replay it. Start a fresh run instead |
| `incomplete` | The journal just stops (crash, kill, Ctrl-C, or still running). Resumable when `invocation.json` exists |

`runs resume` re-runs the saved invocation with the same run id. Journaled steps are replayed, not re-executed. Runs started by `ts/src/cli.ts` or by code have no `invocation.json`; re-run the original command with `--run-id <id>` instead.

### `repro run <capsule>`

Re-runs a Bug Triage repro capsule (`.harness/capsules/<id>/capsule.json`, written by `run triage` when it reproduces an issue). The capsule's command runs from the project root in the hermetic sandbox (allowlisted env, `CI=1`, `TZ=UTC`), as the triage repro gate did. The result is compared with the recording. Exit 0 means it still fails with the recorded signature; exit 1 means it diverged (fixed, flaky or changed).

```bash
harnesskit repro run 42
harnesskit repro run .harness/capsules/42 --runs 5 --json
harnesskit repro run 42 --image node:24-alpine     # container sandbox: no network, read-only root
```

v0 capsules pin only the command and signature. EnvSpec / `env.lock` pinning (design doc 11 §6.4) is not built.

### `eval ...`

Passthrough to the evals CLI in the checkout: `node ts/src/evals/cli.ts list|run <suite> [--model m] [--sanity oracle|null] [--trials N] [--json]|components|report|export`. It exits with that CLI's exit code. If the file is missing, it says so and exits 1.

### `conformance [ts|py|rs ...]`

Runs `python3 conformance/run.py` inside a HarnessKit checkout. Outside one, it explains that this is a repo-development command.

### `doctor`

Checks Node ≥ 22.18, git, pnpm/npm (required), python3, uv, cargo and docker (optional), whether `ANTHROPIC_API_KEY` is set (the value is never printed), that `harnesskit.json` is valid, registry reachability, and that `.harness/` is writable. Exits 1 if a required check fails. `--json` returns `{ok, checks: [{id, label, status: ok|warn|fail|skip, required, detail, hint?}]}`.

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
  ▲ ANTHROPIC_API_KEY   not set (optional)
                        Needed for live runs; cassette replays run offline without it.
  ✓ harnesskit.json     valid · installDir harness/ (optional)
  ✓ registry            14 items · ../harnesskit/registry (local checkout) (optional)
  ✓ .harness/ writable  will be created on first run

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
  "registryDependencies": ["core-types", "jcs", "durable", "runtime", "sandbox", "code-tools", "harness-common"],
  "docs": "docs/design/05-harnesses/coding-agent.md"
}
```

- `type`: `harness`, `primitive`, `adapter`, `tool` or `runtime`. `status`: `stable` or `experimental`.
- `files[].path` is relative to `sourceRoot` (the repo's `ts/src`); `files[].target` is relative to the user's install dir.
- `dependencies` / `devDependencies` are npm specs (`name` or `name@range`). `registryDependencies` are item names, resolved transitively.
- `docs` is a repo-relative design-doc path (no docs site is hosted yet).

Items: `core-types`, `jcs`, `durable`, `runtime`, `anthropic-adapter`, `cassette-adapter`, `scripted-adapter`, `sandbox`, `code-tools`, `harness-common`, `coding-harness`, `triage-harness`, `research-harness`, `multi-agent-harness`.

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
| `HARNESSKIT_REGISTRY` | Registry path or URL (see resolution order) |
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
pnpm test             # node --test: parsing/help, init+add (+ tsc on the copied tree), diff, runs, run, doctor, repro, registry
```

The CLI imports `../ts/src` by relative path instead of going through a pnpm workspace. A workspace would move `ts/`'s lockfile to the repo root and add linking for no gain: inside the monorepo, relative imports run as-is under type stripping, and the publish build bundles them into `dist/`. `cli/` has its own `package.json` and lockfile for its dev tools (TypeScript, `@types/node`). Tests reuse `ts/node_modules` for TypeScript when type-checking copied trees, and drive harnesses offline with `PhaseScriptAdapter` and cassettes.

`ts/src/cli.ts` (the earlier minimal `run` entry) still works; this CLI supersedes it.
