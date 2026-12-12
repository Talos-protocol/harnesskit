# @harnesskit/cli

HarnessKit: the agent harness that gets Opus-level results from a suite of cheaper models.

One Rust engine for every agent, script and model in a project. It gives the agent the context it
needs up front, checks every result against real evidence, and runs a conductor that learns from the
project's record when a cheap model is enough and when to bring in a stronger one.

This package is the `harnesskit` command and the TypeScript client. The engine ships prebuilt for
macOS (arm64, x64), Linux (x64, arm64; glibc 2.28+) and Windows (x64), as an optional dependency
that npm installs for your platform only.

> Status: early development (0.x). Commands and APIs may change between minor versions.

## Install

```bash
npm i -D @harnesskit/cli          # or: pnpm add -D @harnesskit/cli
npx harnesskit init --agent claude-code --agent codex
npx harnesskit doctor
```

Node 22.18 or newer. The npm package called `harnesskit` is an unrelated project; this one is
`@harnesskit/cli`, and its command is `harnesskit`. Without installing it first, run it as
`npx @harnesskit/cli <command>`.

`init` connects the agents to the project: a `harnesskit.toml`, the MCP server, native hooks and
compiled skills (Claude Code, Codex, Cursor, Copilot, Antigravity, Devin). Open your agent in the
project and give it a task; it calls `hk_start`. `harnesskit uninstall` removes what `init` wrote.

## Without an agent app

```bash
npx harnesskit run --agent claude-code --task "total() ignores the quantity; fix it"
npx harnesskit run --issue acme/shop#12
npx harnesskit team --agent claude-code --task "store money as integer cents"
npx harnesskit runs            # recorded runs; `runs replay <id>` re-runs one without a model
npx harnesskit models          # what the conductor has learned, per kind of task
npx harnesskit memory review   # notes agents proposed, for a person to accept or reject
```

## From TypeScript

```ts
import { Harness } from "@harnesskit/cli";

const h = new Harness("solve", { root: ".", model: "anthropic:claude-haiku-5-5" })
  .hook("before_tool", ({ input }) => (String(input.command).includes("kubectl") ? { deny: "Deploys go through CI." } : undefined), { tools: ["shell"] });

const result = await h.run("add(2, 3) returns -1; fix it");
```

The engine runs in process (N-API) when its module loads, and as a child process otherwise.

## Troubleshooting

- **"the engine for … is not installed"**: the optional dependency was skipped. Reinstall without
  `--omit=optional` / `--no-optional`.
- **Another platform**: build the engine (`cargo build --release -p hk-harness` in the repository's
  `rust/`) and set `HARNESSKIT_BIN` to the binary.
- `harnesskit doctor` checks the config, agents, launcher, sandbox, models, memory and skills.

## License

Apache-2.0
