# HarnessKit

One harness engine for every agent, script and model in a project. The engine is Rust; the
`harnesskit` command, the Python package and the TypeScript package are thin layers over the
same binary, so a project's policy, skills, hooks and memory behave the same in Claude Code, in
Codex, in a Python script and in CI. The engine aims to make cheap models do well: it gathers
context up front, repairs malformed tool calls, checks results against objective evidence, and
brings in a stronger model only when a cheap one is stuck.

> Status: early development. Built and tested offline (Rust, Python, TypeScript); host mode has
> been run with Claude Code and Codex on public benchmarks. See [Status](#status).

## In a project

Everything lives in the project. Install it as a dev dependency:

```bash
npm i -D harnesskit            # or: uv add --dev harnesskit   /   pip install harnesskit
npx harnesskit init --agent claude-code --agent codex
```

`init` writes only inside the project:

```
harnesskit.toml            one config: default harness, models, skills, policy, hooks, memory
.harness/skills/           the project's skills (SKILL.md folders, in git)
.harness/hooks/            hook scripts (in git)
.harness/memory/           shared memory and the live board for every agent here (ignored by git)
.harness/runs/<id>/        each run's journal, result and launch record (ignored by git)
.mcp.json, .claude/        Claude Code: the MCP server, native hooks, compiled skills
.codex/, .agents/skills/   Codex (and Cursor, Copilot, Antigravity, Devin with --agent)
```

Then open your agent in the folder and give it a task. It calls `hk_start` and gets back the
code or data the task needs, the project's skills chosen for this task, what the shared memory
recalls, and what other agents currently hold. Its own edits and commands run through the
project's policy; its result is checked before it is accepted; what it learns goes to the shared
memory for the next agent. `harnesskit doctor` checks the setup; `harnesskit uninstall` removes
only what `init` wrote.

Without an agent app:

```bash
npx harnesskit run --task "total() ignores the quantity; fix it" --model anthropic:claude-haiku-5-5
npx harnesskit run --issue acme/shop#12                              # a GitHub issue as the task
npx harnesskit team --task "store money as integer cents"           # plan, worktrees, merge queue
npx harnesskit runs                 # recorded runs; `runs replay <id>` re-runs one without a model
npx harnesskit memory review        # notes agents proposed, for a person to accept or reject
npx harnesskit skills report        # how runs that saw each skill ended
```

From code, the same engine runs in process (PyO3, N-API) or as a child process:

```python
from harnesskit import Harness

h = Harness("analyze", root="data/", model="anthropic:claude-haiku-5-5", advisor="anthropic:claude-opus-5-5")

@h.check(hard=True)
def reconciles(sub):
    return totals_match(sub["sql"]) or "Totals do not reconcile."

@h.hook("before_tool", tools=["data_sql"])
def paid_only(call, event):
    if "status" not in call["input"]["query"]:
        return {"deny": "Totals must filter on status."}

print(h.run("What is the total amount of paid orders?")["landed"])
```

```ts
import { Harness } from "harnesskit";

const h = new Harness("solve", { root: ".", model: "openai-compatible:ollama/qwen3-coder" })
  .hook("before_tool", ({ input }) => (String(input.command).includes("kubectl") ? { deny: "Deploys go through CI." } : undefined), { tools: ["shell"] });
const result = await h.run("add(2, 3) returns -1; fix it");
```

## A suite of models, not one

HarnessKit runs a ladder of models: the cheapest works first, and a task moves up only when the
evidence says its result is not good enough.

```bash
npx harnesskit run --agent claude-code --task "total() ignores the quantity; fix it"   # haiku → sonnet → opus
npx harnesskit team --agent claude-code --task "store money as integer cents"          # Opus plans, Haiku works, failures go up
```

- **Each tier is a Claude Code session** with your login, inside the harness (MCP server,
  hooks, checks, shared memory).
- **The evidence decides, not the model's say-so:** no result or a rejection by the checks
  moves the task up; tests that failed before and pass after accept it; anything else goes to a
  reviewer (a stronger model judging the task, the result and the diff, with no tools, about
  $0.02) that approves or sends it up with reasons.
- **A handoff, not a restart:** the next tier gets what was tried, why it was rejected and the
  diff, and continues from it.
- **In your own session:** when a Claude Code session on a cheap model has its result
  rejected, the engine hands the task up the ladder by itself (`[models] escalation = "auto"`),
  or the agent calls `escalate`.

**The conductor learns from the project's record** ([doc 28](docs/design/28-conductor.md)).
Every attempt is kept with what happened after it: tests passed, the checks rejected it, or the
next model gave the same result or changed it. From that record, per kind of task (tasks like this
one count more), it learns how often each model is right and how far each check can be trusted,
then decides by expected value (`value × P(right) − cost`):

- **where to start**: a kind of task Haiku keeps getting wrong starts at Sonnet;
- **how to check** a result no test proves: a second Haiku run that must give the same answer
  (cheap, and on triage better than a review), a Sonnet review, or nothing when Haiku's record
  on this kind of task is good enough;
- **where to send it**: the next model worth its cost, not always the next one;
- **lessons**: a model that fixes a cheaper one's result writes one line on what went wrong; the
  next similar tasks get it, and lessons that do not help stop being recalled;
- a share of accepted results is audited by the next model, so it learns how often a check lets a
  wrong result through. `harnesskit models` shows what it learned; `harnesskit models rate
  <ladder> right|wrong` adds your verdict;
- **consult**: an agent on a cheap model can ask the strongest model for advice in a short
  session and keep the task, instead of handing it up; the conductor itself may give a model one
  more try with advice when its record says that beats moving up;
- **sandboxed tiers**: models act only through the harness's tools (sandboxed shell, checked
  edits); **shadow mode** (`run --shadow`, then `harnesskit models truth`) learns beside a person
  before going live; `harnesskit runs replay <ladder>` re-derives every decision from the record;
- **any kind of task**: a spec marks the checks that prove a result (`"proof": true`), says how to
  compare two results (`"fingerprint"`), and declares actions that cannot be undone
  (`"irreversible": true`: tiers draft, the accepted result lands once); `[models] minute` prices
  waiting for live work.

```toml
[models]
ladder = ["haiku", "sonnet", "opus"]   # add effort: "haiku@high"
verifier = "sonnet"
escalation = "auto"
learn = true      # false: the fixed ladder
value = 1.0       # what a right result is worth to you, in dollars
```

## What the engine does

- **Harnesses.** Presets `solve` (code), `locate` (triage), `answer` (questions over documents),
  `analyze` (CSV and SQLite), `plan` (the team planner), `bare`; or a JSON spec whose tools,
  checks and landing step are commands in any language.
- **Two ways to drive it.** *Embedded*: the engine runs the loop with any model (`anthropic:…`,
  any OpenAI-compatible endpoint, or a function you write). *Host mode*: an agent with its own
  loop drives it through `harnesskit mcp`.
- **Checks.** Hard checks block only on objective evidence (tests, a schema, a query); soft checks
  advise; every result carries a support label (verified, partial, unverified, rejected), and a
  run never ends empty-handed when a result exists.
- **Hooks.** Typed lifecycle events (`run_start`, `before_model`, `after_model`, `before_tool`,
  `after_tool`, `before_submit`, `after_check`, `on_stuck`, `run_end`), written in Rust, as a
  command, or as a Python or TypeScript function. Each decision is journaled, so a replay gives the
  same answers. The built-in policy (protected paths, no hook bypass or force-push, no changes to
  agent config, secret redaction) and the config's command hooks also run inside each agent's own
  tools through `harnesskit hook`.
- **Skills.** `SKILL.md` folders, ranked against each task by code (BM25 over name and
  description, weighted by how runs that saw them ended), the best few put in context, the rest
  readable with `skill_read`, compiled into each agent's own skills folder.
- **Shared memory.** One store per project (SQLite, safe for many processes): facts and procedures
  with provenance (agent, model, run), notes that stay proposed until a second agent confirms them
  or a person accepts them, staleness when the code they are about changes. A live board holds
  claims with leases (an agent editing a file another agent is editing is told to re-read it and
  keep both changes; `claims = "block"` refuses it instead), released as soon as a result is
  accepted, and posts.
- **Team.** `harnesskit team` plans tasks with owned files, runs them in git worktrees with a model
  per task, and merges them through a queue that runs the project's check after each merge.
- **Context.** Code-built context before the first step, stale reads superseded, long results kept
  as artifacts, compaction by code, and prompt-cache-friendly history.

Design: [doc 25](docs/design/25-harness-engine.md) (the engine), [doc 26](docs/design/26-engine-across-languages.md)
(across languages), [doc 27](docs/design/27-one-engine.md) (project config, skills, hooks, shared memory,
team, and the retirement of the TypeScript harness), [doc 28](docs/design/28-conductor.md) (the
conductor: a model ladder that learns from the project's record), [doc 29](docs/design/29-roadmap.md)
(the plan: a general harness that improves itself).

## Layout

| Path | Contents |
|---|---|
| `rust/` | The engine: `hk-kernel` (the general harness kernel), `hk-harness` (environments, presets, config, skills, hooks, shared memory and board, installers, team, the `harnesskit` command), `hk-context`, `hk-memory`, `hk-evidence` (the engines), `hk-engine` (their service binary), `hk-py` and `hk-node` (in-process bindings) |
| `python/` | The `harnesskit` Python package: the client and the command |
| `ts/` | The `harnesskit` npm package: the client and the command; and the eval tooling (`ts/src/evals`) |
| `skills/` | Starter skills (`harnesskit init --starter-skills`) |
| `evals/` | Benchmarks, pre-registered experiments and their results |
| `docs/design/` | Design docs |
| `site/` | Website (its pages still describe the earlier TypeScript product) |

## Development

```bash
make test       # Rust, then the TypeScript and Python clients against the built binary
make lint       # rustfmt and clippy
make package    # the npm package and a wheel for this machine
```

## Status

| Area | State |
|---|---|
| Engine: kernel, presets, specs, sandbox, journal and replay | Done; tested with scripted models, a local HTTP server and the benchmarks' graders |
| Hooks, skills, project config | Done; tested in Rust, through the binary, and from Python and TypeScript on both transports |
| Shared memory and board in host mode | Done; tested with several concurrent `harnesskit mcp` servers and native hooks |
| Installers for six agents | Claude Code, Codex, Cursor, Copilot, Antigravity, Devin: config files written and removed, tested; live runs only with Claude Code and Codex |
| Team | Done; tested with scripted models on a git repository (worktrees, merge queue, check) |
| Web search, GitHub issues | Brave, Tavily, Exa, SearXNG; `gh` or the REST API. Offline-tested, not live-verified |
| Packages | npm (`harnesskit` + per-platform engine packages) and PyPI (`harnesskit` per-platform wheels) built by `.github/workflows/engine-release.yml`; not published yet |
| Live results | Host-mode rounds with Claude Code and Codex in `evals/experiments/results/` |
