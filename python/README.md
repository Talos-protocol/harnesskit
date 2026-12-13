# harnesskit-cli

HarnessKit: the agent harness that gets Opus-level results from a suite of cheaper models.

One Rust engine for every agent, script and model in a project. It gives the agent the context it
needs up front, checks every result against real evidence, and runs a conductor that learns from the
project's record when a cheap model is enough and when to bring in a stronger one.

This package is the `harnesskit` command and the Python client (`import harnesskit`). Wheels carry
the engine prebuilt for macOS (arm64, x64), Linux (x86_64, aarch64; glibc 2.28+) and Windows (x64),
for Python 3.11 and newer.

> Status: early development (0.x). Commands and APIs may change between minor versions.

## Install

```bash
uv add --dev harnesskit-cli        # or: pip install harnesskit-cli
uv run harnesskit init --agent claude-code --agent codex
uv run harnesskit doctor
```

The PyPI project called `harnesskit` is unrelated; this one is `harnesskit-cli`. The command and
the import name are `harnesskit`. To try it without adding it to a project: `uvx --from harnesskit-cli harnesskit --help`.

`init` connects the agents to the project: a `harnesskit.toml`, the MCP server, native hooks and
compiled skills (Claude Code, Codex, Cursor, Copilot, Antigravity, Devin). Open your agent in the
project and give it a task; it calls `hk_start`. `harnesskit uninstall` removes what `init` wrote.

## The user guide

Everything, step by step: **[the HarnessKit user guide](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/README.md)**.

| | |
|---|---|
| [Quickstart](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/02-quickstart.md) | A bug fixed under the harness in five minutes |
| [Agents](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/03-agents.md) | Claude Code, Codex, Cursor, Copilot, Antigravity, Devin: what each gets |
| [The kits](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/04-kits.md) | `solve`, `locate`, `answer`, `analyze`, `plan`, `bare`: when to use each |
| [Have a kit built for you](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/11-build-a-kit.md), [test it](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/12-test-a-kit.md), [use it](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/13-use-your-kit.md), [cookbook](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/14-kit-cookbook.md) | `harnesskit build` interviews you and writes a proven kit for your own kind of work |
| [Models and the ladder](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/05-models.md) | Every provider; cheap models first, stronger ones only when needed |
| [Teams](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/06-teams.md) | A big change split across agents, merged safely |
| [Skills](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/07-skills.md), [Memory](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/08-memory-and-board.md), [Hooks and policy](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/09-hooks-and-policy.md) | Teach, share and guard every agent in the project |
| [Your own kit](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/10-custom-kits.md) | Support replies, data jobs, games: a JSON spec |
| [From code](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/15-from-code.md) | The Python and TypeScript clients |
| [Configuration](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/16-configuration.md), [Commands](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/17-commands.md), [Troubleshooting](https://github.com/Talos-protocol/harnesskit/blob/main/docs/guide/19-troubleshooting.md) | Reference |

## From Python

```python
from harnesskit import Harness

h = Harness("analyze", root="data/", model="anthropic:claude-haiku-5-5")

@h.hook("before_tool", tools=["data_sql"])
def paid_only(call, event):
    if "status" not in call["input"]["query"]:
        return {"deny": "Totals must filter on status."}

print(h.run("What is the total amount of paid orders?")["landed"])
```

The engine runs in process (PyO3) when its module loads, and as a child process otherwise.

## Without an agent app

```bash
harnesskit run --agent claude-code --task "total() ignores the quantity; fix it"
harnesskit run --agent claude-code --issue acme/shop#12
harnesskit runs            # recorded runs; `runs replay <id>` re-runs one without a model
harnesskit models          # what the conductor has learned, per kind of task
harnesskit memory review   # notes agents proposed, for a person to accept or reject
```

On another platform, build the engine (`cargo build --release -p hk-harness` in the repository's
`rust/`) and set `HARNESSKIT_BIN` to the binary. `harnesskit doctor` checks the setup.

## License

Apache-2.0
