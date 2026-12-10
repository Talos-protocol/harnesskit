# 27. One engine: project config, hooks, skills, shared memory, team

Status: built (2026-12-10). Supersedes the TypeScript harness (docs 08–19 describe it; they stay
as history). Builds on doc 25 (the engine) and doc 26 (the engine across languages).

## 1. What changed and why

Before this, HarnessKit had two harness implementations: the TypeScript kernel with its recipes,
MCP server, hooks, skills runtime and CLI (about 23,500 lines), and the Rust engine. Measured on
the same tasks, the Rust engine matched or beat the TypeScript harness at about a third of the
cost (doc 25 §12). Two implementations drift, and every feature had to be built twice.

Now there is one engine. Everything that decides quality is in Rust; the command line, the
Python package and the TypeScript package are clients of one binary, `harnesskit`.

| Before | After |
|---|---|
| `ts/src/{kernel,recipes,serve,hosts,skills,verify,orchestrate,…}`, `cli/` | `rust/crates/hk-harness` (`harnesskit` binary) |
| Python loop, journal, adapters | the Python client of the engine |
| `rust/src` (a Rust port of the TypeScript runtime) and `conformance/` | gone: one implementation needs no conformance suite |
| `spec/`, `registry/` (copy-the-source components) | gone |
| 24 skills bound to TypeScript phases | 9 starter skills for the Rust presets |
| `ts/src/evals` driving the TypeScript harness | `ts/src/evals` as tooling only (lift experiments on public benchmarks) |

## 2. A project

Everything is in the project directory (§9 of the user guide in README.md):

- `harnesskit.toml`: `[harness]` default harness, model, advisor, sandbox, profile; `[memory]`
  mode (`shared`, `run`, `off`) and path; `[skills]` paths and top-k; `[policy]` protected paths,
  claims mode, bypass rules, redaction; `[[hooks]]` command hooks; `[agents]` connected agents;
  `[web]` search provider; `[team]` parallelism, check, planner. Unknown keys are errors.
- `.harness/skills/`, `.harness/hooks/` are the project's and go in git;
  `.harness/{memory,runs,worktrees,team,index,tmp}/` are local state and are ignored.

Every entry point reads the config the same way: the project root is the nearest folder with
`harnesskit.toml`, else the git repository (`config::find_root`). A worktree run passes the main
project explicitly (`project` in the launch spec), so its memory and config are the project's.

## 3. One assembly path

`launch::assemble` builds a run's harness from a harness reference and the project:

1. the preset or spec;
2. memory: `shared` opens the project's store and board (`shared::Shared`): recall comes through
   a context provider with item ids, lessons the harness derives are written with the agent's
   provenance, and in host mode (and team runs) the memory and board tools are offered;
3. skills: loaded, filtered to the harness, a provider that places the selected ones in the first
   message, and `skill_read`;
4. web tools when configured;
5. hooks: the built-in policy, claims, the config's commands, then the host's functions.

Embedded runs (`execute`), host mode (`mcp::serve`) and the bindings all go through it.
Providers that size themselves (skills, memory) do not take a share of the budget the preset's
providers split (`ContextProvider::budgeted`), so a project with no skills and an empty store
gets exactly the brief it got before.

## 4. Hooks

Kernel (`hk_kernel::hooks`): an `Event` enum, a `HookResult` (decision, reason, input, output,
context, stop) and `fire`, which runs the hooks that want an event in order. The first deny or
stop ends the chain; a rewritten input is what the next hook sees; contexts concatenate. Every
call is a journaled activity, so a replay answers from the journal without running hooks. A hook
that fails is skipped and recorded (`hook.error`) unless it fails closed.

Both drivers fire the same events: the kernel's own loop and the external driver for agents with
their own loop. What each event can do is in the module's table.

Hooks come from four places, one interface:

| Source | Where | Notes |
|---|---|---|
| Built-in policy (`policy::PolicyHook`) | Rust | protected paths, agent and HarnessKit config, bypass commands (`--no-verify`, `git push`, history rewrites, hook-skipping env vars), secret redaction in tool output |
| Claims (`policy::ClaimsHook`) | Rust, on the board | an edit holds the file for this agent; another agent's file is refused (`block`) or warned about (`warn`) |
| Commands (`[[hooks]]`) | any language | JSON in on stdin (`event`, `payload`, `harness`, `run_id`, `root`); JSON out, nothing, or exit 2 with a reason; timeout; `on_error = allow / deny` |
| Host functions | Python, TypeScript | a `hook` effect over the co-iterator (`@h.hook(...)`, `h.hook(...)`) |

Shell commands are parsed (quotes, separators, redirections, `sh -c`, wrappers like `sudo` and
`env`) to find what they write and which hooks they skip; the analysis is a port of the
TypeScript guard's.

**In the agents' own tools.** `init --agent` registers `harnesskit hook --host <agent>` in each
agent's native hook file. `pre-tool` maps the agent's call to the harness's terms (Claude Code's
`Edit` is `fs_edit` with a `path`, `Bash` is `shell`, Codex's `apply_patch` is one `fs_edit` per
file) and runs the same hooks with `before_tool`, answering in the agent's own format (Claude
Code's `permissionDecision`, Codex's exit 2, Cursor's `permission`, …). `session-start` and
`prompt` give Claude Code and Codex the shared memory and the board as context; `session-end`
releases the session's claims. The hook never blocks on its own errors.

## 5. Skills

`skills.rs`: a `SKILL.md` folder (the Agent Skills layout; YAML front matter read by a small
subset parser: maps, lists, quoted and block scalars). Optional
`metadata.harnesskit.harness` scopes a skill to presets.

- **Selection by code.** BM25 of the task's terms over each skill's name and description (twice)
  and the start of its body, times `0.5 + prior`, where the prior is how often runs that saw the
  skill ended verified (a partial counts half), from one success in two with no runs. The top k
  go into the first message within a budget; a skill too long to include is listed by name.
- **Measured.** The run records which skills it saw (selected and read) and the board stores
  them with the run's support (`skill_runs`). `harnesskit skills report` shows each skill's runs
  and flags one with at least five runs and a score under 0.3.
- **Lint.** Names (lowercase, hyphenated, equal to the folder), descriptions (present, under
  1024 characters, saying when to use it), body size, scopes naming real presets, tools that
  exist, references that exist, and overlapping descriptions.
- **Compiled out.** `sync` writes each skill to `.claude/skills/` or `.agents/skills/` with a
  `.harnesskit-generated` mark, rewrites only what changed, removes what it wrote when a skill
  goes, and never touches a folder without the mark.

## 6. Shared memory and the board

The memory engine (`hk-memory`, doc 21) was already multi-process safe (SQLite WAL, one
transaction per write, a sync before reads). What host mode adds:

- **Provenance per agent.** Every write records the run and, as evidence, `agent:<label>` and
  `model:<ref>`. The agent is the process that started the server: the nearest ancestor named as
  a known agent (claude, codex, cursor, …), else the nearest that is not a shell or package-runner
  wrapper (`board::agent_identity`); `HK_AGENT_OWNER` overrides it. The MCP server and the native
  hook of one session resolve to the same owner.
- **Trust.** Agent notes are written as notes, which the engine keeps proposed until another run
  writes the same note (it promotes them) or a person accepts them. With
  `memory.trust_verified`, a verified run's notes are accepted when it ends.
- **Recall everywhere.** The `hk_start` brief, the first message of an embedded run, the start
  of a Claude Code or Codex session, and each prompt.
- **Tools.** `memory_search`, `memory_note`, `memory_feedback` (by item id), `board_claim`,
  `board_release`, `board_post`, `board_read`.
- **The board** (`board.rs`, `board.db` next to `memory.db`): claims on files, folders, globs or
  tasks with leases (renewed by edits, released at the end of a run or session, expiring on
  their own after a crash); posts (finding, decision, question, status); agents seen recently;
  skill outcomes.

## 7. Team

`team.rs`. A plan is tasks with owned files and dependencies; the `plan` preset writes one with a
read-only look at the code, checked as a valid graph. Tasks run in waves, overlapping file sets
never at once, each in a git worktree from the integration branch, each with its own model if
the plan says so, all on the project's memory and board (a task's run is the owner of the claims
made for it). A merge queue merges finished tasks in plan order; after each merge the check
runs, and a merge stays only when the check passes or fails on nothing that was not failing
before (other tasks may still be on their way). A conflict is retried once on top of the new
state; a merge that breaks the check is undone. Nothing is pushed, and the working tree must be
clean.

## 8. The model ladder

`ladder.rs`. A suite of models instead of one: tiers cheapest first (`[models] ladder`, each a
Claude Code model with an optional effort), each run as a Claude Code session in the harness.
After a tier, the engine's own record decides (`ladder::evidence`):

| Evidence | Decision |
|---|---|
| no result, or the checks rejected it | next tier |
| tests that failed before the change pass after it, no new failures | accept |
| anything else (no test proves it) | the reviewer: APPROVE accepts, REJECT sends it up with its reasons |
| the last tier | keep its result |

The **reviewer** is a lean session: a short system prompt and no tools, given the task, the
result, the diff, the changed files in full and, for questions, the documents. A default Claude
Code session costs about eight times more for the same verdict, and one allowed to explore cost
forty times more in a probe.

A tier that takes over gets a **handoff**: each earlier tier's result and why it was not
accepted, and their diff (the working tree keeps their changes unless `handoff = "reset"`).

**Routing:** the board records the tier each accepted task needed (`routes`). A new task whose
words overlap at least two earlier ones (Jaccard ≥ 0.35) that all needed a higher tier starts at
the lowest of those tiers.

**The conductor** (doc 28) replaces the fixed rules above when `[models] learn` is on (the
default): it keeps every attempt as experience, labels it by what happened after it, and decides
where to start, how to check an unproven result (a second run that must agree, a review, or none)
and where to send it by expected value from that record.

**Three ways in:** `harnesskit run --agent claude-code`; an agent's own session (its MCP server
hands a rejected task up from the session's tier, or the agent calls `escalate`; tier sessions
run with `HK_ESCALATED` so they never escalate themselves); and `harnesskit team --agent
claude-code`, where the planner is the top tier and each task climbs the ladder in its worktree,
on the project's board as the task's owner.

## 9. The command and the packages

`harnesskit`: `init`, `sync`, `uninstall`, `run` (`--issue`, `--harness team`), `team`, `runs`
(`show`, `replay`), `memory` (`review`, `search`, `list`, `accept`, `reject`, `forget`, `stats`),
`board` (`release`, `post`), `skills` (`list`, `lint`, `report`, `show`, `compile`), `models`
(`rate`), `doctor`,
`mcp`, `hook`, `serve`, `harnesses`, `profile`.

`runs replay` copies a run's journal and re-runs its recorded launch with a model that fails if
called, so it either reproduces the result from the journal or says the run diverged.

Packages: npm `harnesskit` (a launcher and the compiled TypeScript client) with
`@harnesskit/engine-<platform>-<arch>` optional dependencies (the binary and the N-API module);
PyPI `harnesskit` per-platform wheels (the binary in `harnesskit/bin`, the PyO3 module, and a
`harnesskit` console script that execs the binary). Both launchers tell the binary how the
project starts it (`HARNESSKIT_LAUNCHER`), so `init` writes agent configs that work from the
project only (`npx --no-install harnesskit`, `uv run harnesskit`, `.venv/bin/harnesskit`).

## 10. What is not done

- The website's pages describe the TypeScript product.
- Installers for Cursor, Copilot, Antigravity and Devin write and remove config files (tested),
  but only Claude Code and Codex have run against the engine live.
- Web search and the GitHub REST path are offline-tested only.
- Packages are not published.
- Windows runs without an OS sandbox; the agent identity falls back to the session id there.
