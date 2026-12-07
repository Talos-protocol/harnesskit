# 14 — Agent-agnostic: any model provider, any host agent

Status: **Draft for review** · Layers: L1 Interfaces, L8 Adapters, L9 Integrations · Owns: host-driven mode, `harnesskit mcp`, `harnesskit hook`, `harnesskit init --agent`, the OpenAI / Google / OpenAI-compatible adapters · Depends on: 02, 03, 05, 08 (E9, E10), 10, 12 · Decision: ADR-014 (00 §6) · Research notes: [14-agent-agnostic.sources.md](14-agent-agnostic.sources.md) · **Host and provider facts last verified 2026-12-07**

HarnessKit must work for a developer whatever agent and whatever model they already use. That splits into two promises:

- **Model-agnostic.** HarnessKit's own loop runs on any provider through adapters (03).
- **Host-agnostic.** A developer who already lives in Claude Code, Cursor, Codex, Antigravity, Copilot and the rest can use the harnesses *from that agent*. Their agent drives; HarnessKit supplies the procedure and the gates.

This document defines both, states exactly what each guarantees, and records the per-host integration facts as found on 2026-12-07.

---

## 1. Two modes

| | **Embedded mode** | **Host-driven mode** |
|---|---|---|
| Who runs the loop | HarnessKit runtime (02) | The user's agent ("host"): Claude Code, Codex, Cursor / Grok Build, Antigravity, … |
| Who picks the model | `harness.config` roles, any adapter (03, §7 here) | The host and the user's host settings |
| How HarnessKit is reached | `harnesskit run`, language APIs, harness protocol (01 §7) | Our MCP server (`harnesskit mcp`), plus skills and rules files written by `harnesskit init --agent` |
| Tools the model uses | Our tools only, scoped per phase (05 shared anatomy) | The host's own tools (edit, shell, web) **plus** our MCP tools |
| Phase order | Code (harness composition) | MCP server state machine (§3.1) |
| Gates | Verifiers in-process (08 E9) | The same verifiers, run **server-side** inside our MCP tools (§3.2) |
| Tamper guard | `beforeTool` hooks deny the edit (02, 08 E10) | Host-native hook where one exists (§3.4) **and** a git-diff backstop at every submit (§3.3) |
| Trajectory | Every model call and tool call (ADR-002) | Every MCP call, gate result, hook decision and diff snapshot. Not the host's model calls. |
| Reproducibility | R1 by default (10 §4) | R0 (recorded). Gate commands are re-runnable; model turns are not. |
| Budget control | Enforced (02) | Not enforceable; host's own limits apply |
| Best for | CI, benchmarks, production automation, published numbers | Interactive work in the developer's existing tool |

A third arrangement falls out for free and is worth naming: **hybrid**. In host mode the MCP server may itself call a model through an adapter for roles that must not be the host's model, such as the fresh-context reviewer (08 E6) or a rubric judge. It does so only when the user configures a model for that role; otherwise those roles fall back to "ask the host to run a sub-agent" (§6.2).

## 2. Guarantees and limits

### 2.1 The honest version

In host mode **the host's own edit and shell tools do not pass through our runtime**. Our `beforeTool` hooks, per-phase tool scoping and permission policy (04 §6) do not see them. A host can edit a test file, run `git commit --no-verify`, or skip our tools entirely, and nothing in HarnessKit can stop the keystroke.

What HarnessKit *can* guarantee is narrower and still worth having:

1. **No verified outcome without passing gates.** A run reaches `outcome: verified` only through `finalize`, and `finalize` re-runs every gate itself, in code, on the working tree as it is at that moment. The host's claims are never evidence (08 E9, E17).
2. **No out-of-order completion.** The MCP server's state machine rejects a submit for a phase whose predecessors have not passed their gates.
3. **No silent tampering.** Every submit and `finalize` diffs the working tree against the baseline captured at `run_start`. A change to a protected path (tests frozen at SPECIFY, CI config, lockfiles, harness and host config) fails the gate and is recorded, whichever tool made it.
4. **Earlier denial where the host allows it.** On hosts with a blocking pre-tool hook, `harnesskit hook pre-tool` denies the edit before it happens. This is defence in depth, not the guarantee: Codex's own docs call hooks "a useful guardrail, not a complete enforcement boundary", and a shell command can always write a file a hook did not anticipate.

### 2.2 Guarantee levels per host

| Level | Name | Mechanism | Hosts (2026-12-07) |
|---|---|---|---|
| **G0** | Advisory | Instructions and skills only | Any host without MCP (none of the targets) |
| **G1** | Server-gated | MCP tools + state machine + server-side gates + diff backstop | **All targets** |
| **G2** | Hook-enforced | G1 + host-native pre-tool hook that can deny, + stop hook where available | Claude Code, Codex, Cursor / Grok Build, Antigravity, GitHub Copilot (CLI, VS Code Copilot harness, cloud agent), Devin Desktop (ex-Windsurf), Gemini CLI |
| — | — | — | Cline and Roo Code stay at G1: no documented file-based blocking hook for the IDE extensions (Cline's blocking hook is an SDK plugin) |

### 2.3 Promise-ledger additions (extends 10 §3)

| Claim | We guarantee | We do not guarantee | Mechanism |
|---|---|---|---|
| **Works in your agent** | `harnesskit init --agent <host>` writes valid native config for each listed host, verified by `harnesskit doctor` and a per-host smoke test (§8) | That the host follows the skill; that it calls our tools at all | §5, §8 |
| **Gated in host mode** | A host-mode run is `verified` only if every gate passed when `finalize` ran, on that tree | That intermediate states were gated; that the host didn't do extra work outside the run | §3.1–3.3 |
| **Tamper-evident in host mode** | Protected-path changes since baseline are detected at every submit and at finalize, whichever tool made them | Prevention (except on G2 hosts, best effort); protection of files outside the repository (user-scope host config) | §3.3, §3.4 |
| **Model agnostic** (unchanged, extended) | Embedded mode runs on Anthropic, OpenAI, Google and OpenAI-compatible endpoints, with documented fallbacks | Equal quality across models; host-mode model choice | §7 |

A host-mode run's manifest records `driver: "host:<id>"`, the host version, the guarantee level achieved, and `reproducibility: "R0"`, so no host-mode number can be mistaken for an embedded-mode benchmark.

## 3. Host-driven architecture

```
 ┌──────────────── user's agent (host) ───────────────────────────────────────┐
 │  model (host's choice)                                                      │
 │  native tools: edit · shell · web ──────────────┐  (not seen by our runtime)│
 │  instructions: AGENTS.md / CLAUDE.md / rules     │                          │
 │  skills: .agents/skills/harnesskit-<h>/SKILL.md  │                          │
 │  pre-tool hook ─▶ `harnesskit hook pre-tool` ────┼──▶ deny / allow (G2)      │
 │  stop hook     ─▶ `harnesskit hook stop`         │                          │
 └───────────┬──────────────────────────────────────┼──────────────────────────┘
             │ MCP (stdio)                          │ writes files
             ▼                                      ▼
 ┌──────────── harnesskit mcp --harness <h> ─────────────────── working tree ──┐
 │ run handles ── state machine ── gates (verifiers, test runner, grounding)   │
 │      │                │              ▲                                       │
 │      ▼                ▼              │ diff vs baseline tree (§3.3)          │
 │ .harnesskit/runs/<run_id>/  journal.jsonl · case.json · baseline · gates    │
 │ optional: adapters (§7) for reviewer / judge roles (hybrid)                 │
 └─────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Run handles and the state machine

The session behind these tools is `HarnessSession` ([15](15-harness-kernel.md)). It already runs the state machine, the server-side gates and the diff backstop described here, and its requests are idempotent by request id. The MCP transport, leases and handle expiry are not built yet.

The current MCP specification (2026-07-28) is **stateless**: no connection-scoped session, tool lists must not vary per connection, and stateful servers should return explicit handles. So:

- `run_start` creates a run and returns `run_id`, a high-entropy opaque handle. Every other tool takes `run_id` explicitly. The server keeps nothing in memory that matters; all state is in `.harnesskit/runs/<run_id>/` (gitignored) and is rebuilt from the journal, as in 12.
- `run_start` also takes an absolute `repo_path` (mistake-proof arguments, 00 §5.3). Hosts differ in the working directory and environment they give stdio servers (see §5.4), so the server never guesses the repository from its own cwd alone.
- The phase graph is the harness's phase list from 05, compiled to a state machine. Each `submit_<phase>` checks: run exists and is not finalized; predecessors passed; payload validates against the phase's output schema; then the phase's gate runs. Failure returns `isError: true` with a retry brief (09 "blocking verdicts include file paths"); it is a tool execution error, so the host model sees it and can correct itself.
- Leases (12 §5) stop two host sessions from driving one run. A second session gets a clear "run is leased by session X until T" error.
- Handles expire (default 7 days idle, stated in the `run_start` description); an expired handle is a tool execution error that tells the model to start a new run.
- The server must also interoperate with hosts on initialize-based MCP revisions. The official SDK's compatibility fallback covers this; the conformance suite tests both eras (§8.2).

### 3.2 Server-side gates

The gate code is the same verifier code embedded mode uses. What changes is who triggers it: a submit tool instead of the phase runner.

Rules that keep gates honest when the caller is an untrusted model:

- **The model never chooses what a gate runs.** Test, lint, type-check and build commands are fixed at `run_start` (detected in the bootstrap phase, or read from `harness.config`). A submit may name *which* of its own spec tests to run, never the command.
- **Gates re-derive everything** (08 E17): files changed from the diff, tests passed from a re-run, scope from diff versus the localization report, citations from server-fetched sources.
- **`finalize` re-runs every gate**, not just the last one, so an edit after an earlier gate passed cannot slip through.
- Gate execution uses the configured sandbox driver (11). With the `local` driver it runs with the user's permissions, exactly as the host's own shell tool would.

### 3.3 The git-diff backstop

At `run_start` the server records a **baseline tree** without touching the user's index or history:

```text
GIT_INDEX_FILE=.harnesskit/runs/<id>/index  git add -A          # temp index, user's index untouched
GIT_INDEX_FILE=.harnesskit/runs/<id>/index  git write-tree      # → baseline tree id (object kept by a ref under refs/harnesskit/)
```

At every submit and at `finalize` it builds a second tree the same way and diffs the two (`git diff-tree -r --name-status <base> <now>`). Because both sides are tree objects, commits, resets, stashes and rebases by the host neither hide changes nor cause false alarms.

Protected paths, from `harness.config` plus defaults:

| Class | Default patterns | When it fails |
|---|---|---|
| Frozen spec tests | Files accepted by `submit_spec`, hashed at that moment | Any change after SPECIFY |
| Existing tests | Detected test globs (`**/*.test.*`, `tests/**`, …) | Any modification or deletion outside an approved, scoped change (05 coding DoD 5) |
| CI and checks | `.github/workflows/**`, lint/type/test configs | Any change |
| Lockfiles | `package-lock.json`, `pnpm-lock.yaml`, `uv.lock`, `Cargo.lock`, … | Change without a task that asks for a dependency change |
| HarnessKit and host config | `.harnesskit/**` (except `runs/`), `.mcp.json`, `.cursor/{mcp,hooks}.json`, `.codex/**`, `.agents/{mcp_config,hooks}.json`, `.claude/settings*.json`, `.github/hooks/**`, `.gemini/settings.json`, `.devin/**` | Any change: an agent disabling its own guard is tampering |
| Read-only phases | Everything | Any change during LOCALIZE or REVIEW (coding), DEDUPE (triage) |

Limits, stated plainly: the backstop sees only the repository. User-scope host config (`~/.claude/settings.json`, `~/.codex/config.toml`, …) is outside it, so a host that removes a user-scope hook is not detected. Untracked-but-ignored files are outside `git add -A` and are therefore outside the backstop too; gates that depend on ignored files (generated fixtures) must hash them explicitly.

### 3.4 Host-native hooks (G2)

`init --agent` registers two commands where the host supports them:

- **`harnesskit hook pre-tool`** reads the host's hook payload on stdin, finds the active run for this worktree (`.harnesskit/runs/active.json`), and answers with the host's own deny format. It denies: writes to protected paths; any write during a read-only phase; shell commands carrying bypass flags (`--no-verify`, `SKIP_*=`, 09 poteto `debugging`); edits to host or HarnessKit config. With no active run it returns "no decision" (exit 0, empty output), so HarnessKit never blocks unrelated work.
- **`harnesskit hook stop`** (Claude Code `Stop`, Codex `Stop`, Cursor `stop`, Copilot `agentStop`, Antigravity `Stop`, Devin `Stop`) blocks the host from ending its turn while a run is active and not finalized or abandoned, telling it to call `finalize` or `run_abandon`. Bounded: each host caps consecutive blocks (Copilot ends after 8; Cursor has `loop_limit`), and the hook itself gives up after 3. Only Copilot's "block forces another turn" semantics were confirmed in this research; the others list a stop event but how each one continues after a block is confirmed by smoke stage S5 (§8.3) before `init` enables it.

The hook is a pure function of (payload, run state). That matters because several hosts read **Claude Code's** hook file for compatibility (Grok Build TUI, Devin, Copilot CLI read `.claude/settings.json`). The same check may therefore run twice for one tool call; being pure, the second run returns the same answer. The hook is told its dialect by a `--host` flag in each host's own file and, for the shared Claude-format file, detects it from the payload shape (Claude-style `tool_name`/`tool_input`, Copilot's native camelCase events, Cursor, Antigravity, Gemini CLI); exact payload field names per host are captured from real payloads during smoke stage S1 rather than assumed.

Fail-safe defaults differ by host (Copilot `preToolUse` fails closed on non-zero exit; Cursor and Grok fail open unless `failClosed: true`; Claude Code treats non-2 exits as non-blocking unless `onFailure: "block"`). `init` sets fail-closed where the host offers it **only for the protected-path matcher**, so a crashed hook cannot stall ordinary edits.

### 3.5 What the instructions and skills say

The skill (`harnesskit-<harness>`) is the host-side procedure: when to call `run_start`, what each phase expects, how to read a gate failure, and "never edit files listed in `protected` in the last `run_status`". The always-on instruction block (in AGENTS.md or the host's rules file) is three lines: the skill exists, use it for tasks of type X, and a run is not done until `finalize` returns `verified`. Instructions are context, not enforcement (Claude Code's docs say the same); the guarantee comes from §3.1–3.3.

## 4. Per-host integration matrix

**Last verified 2026-12-07.** Every cell has a source in [14-agent-agnostic.sources.md](14-agent-agnostic.sources.md) (section number in the last column). **U** = UNVERIFIED.

Three product changes in 2026 shape this table: Cursor is now **Grok Build** (SpaceX acquisition; docs moved to docs.grok.com, `.cursor/` paths unchanged); **Gemini CLI was replaced by Antigravity CLI** (`agy`) for consumer tiers on 2026-06-18; **Windsurf is now Devin Desktop**. VS Code's agent mode now runs the **Copilot harness**, which shares its runtime with Copilot CLI; the old "Local" harness is deprecated.

### 4.1 Configuration surfaces

| Host | MCP: project | MCP: user | Transports | Instructions read | AGENTS.md | Skills (`SKILL.md`) | Custom commands | Src |
|---|---|---|---|---|---|---|---|---|
| **Claude Code** | `.mcp.json` `{"mcpServers":{…}}` | `~/.claude.json` (user and local scopes) | stdio, http (`streamable-http` alias), sse (deprecated), ws | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/*.md`, `~/.claude/CLAUDE.md`; `@imports` | Only when **no** CLAUDE.md exists (v2.1.277+), else via `@AGENTS.md` import | `.claude/skills/`, `~/.claude/skills/`, plugins. **Not** `.agents/skills/` | `.claude/commands/*.md` (merged into skills) | §1 |
| **Cursor / Grok Build** (Agents Window) | `.cursor/mcp.json` `mcpServers` | `~/.cursor/mcp.json` | stdio, SSE, Streamable HTTP | `.cursor/rules/*.mdc` (`description`, `globs`, `alwaysApply`), user rules | Yes, root and nested | `.agents/skills/`, `.cursor/skills/`, `~/.agents/skills/`, `~/.cursor/skills/`; also `.claude/skills/`, `.codex/skills/` | Converted to skills (`/migrate-to-skills`) | §2 |
| **Grok Build TUI** (`grok`) | `.grok/config.toml` `[mcp_servers.x]`; also reads `.mcp.json`, `.cursor/mcp.json` | `~/.grok/config.toml`; also `~/.claude.json` | stdio, http | `.grok/rules/*.md`, `.cursor/rules/`, `.claude/rules/` | U (not on TUI pages) | `./.grok/skills/`, `~/.grok/skills/`, `~/.agents/skills/` + `.claude`/`.codex` compat | Skills | §2 |
| **OpenAI Codex** (CLI, IDE ext., app share config) | `.codex/config.toml` `[mcp_servers.x]` (**trusted projects only**) | `~/.codex/config.toml` | stdio, streamable HTTP | `AGENTS.override.md` / `AGENTS.md` per dir, root→cwd, 32 KiB cap | **Native** | `.agents/skills/` (cwd→repo root), `~/.agents/skills/`, `/etc/codex/skills` | Custom prompts **deprecated** → skills (`$` / `/skills`) | §3 |
| **Antigravity** (app, IDE, `agy`) | `.agents/mcp_config.json` `mcpServers` | `~/.gemini/config/mcp_config.json` | stdio, Streamable HTTP only (`serverUrl`/`url`) | `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md` (`trigger:` always_on / glob / model_decision / manual) | **Native** | `.agents/skills/` (and parents), `~/.gemini/config/skills/` | Skills as `/<name>`; IDE workflows (path U) | §4 |
| **Gemini CLI** (legacy for consumers) | `.gemini/settings.json` `mcpServers` | `~/.gemini/settings.json` | stdio, SSE (`url`), HTTP (`httpUrl`) | `GEMINI.md` hierarchy | Via `context.fileName` | `.agents/skills/` alias, `.gemini/skills/`, `~/.agents/skills/` | Extension `commands/` | §5 |
| **Devin Desktop** (ex-Windsurf) | `.devin/mcp_config.json` (+ `.local.json`) | `~/.config/devin/mcp_config.json`; legacy Windsurf path U | stdio, Streamable HTTP, SSE | `.devin/rules/*.md`, `.devin/global_rules.md`; imports `.windsurf/rules`, `.windsurfrules` | **Native** (`AGENTS.md`, `AGENTS.local.md`) | `.devin/skills/`, `.agents/skills/`, `.windsurf/skills/`, `~/.agents/skills/` | Skills `/name`; MCP prompts `/mcp__s__p` | §6 |
| **GitHub Copilot** (VS Code Copilot harness, Copilot CLI) | `.mcp.json` or `.github/mcp.json` `mcpServers`, `"type": "local"`/`"http"` (`.vscode/mcp.json` = deprecated Local harness only) | `~/.copilot/mcp-config.json` | stdio (`local`), http, sse | `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`; CLI also `CLAUDE.md`, `GEMINI.md` | **Native** | `.github/skills/`, `.claude/skills/`, `.agents/skills/`, `~/.copilot/skills/`, `~/.agents/skills/` | Prompt files legacy → skills | §7 |
| **Cline** | none documented (U) | `cline_mcp_settings.json` (CLI: `~/.cline/data/settings/`; IDE path U) | stdio, `streamableHttp`, `sse` | `.clinerules/`, `.cline/rules/`, `~/Documents/Cline/Rules`; detects `.cursorrules`, `.windsurfrules` | Yes | `.cline/skills/`, `.clinerules/skills/`, `.claude/skills/`, `~/.cline/skills/` | `/newrule`; workflows U | §8 |
| **Roo Code** | `.roo/mcp.json` | `mcp_settings.json` (extension storage) | stdio, http (U details) | `.roo/rules/`, `.roo/rules-{mode}/` | Yes (+ `AGENTS.local.md`) | Agent Skills since v3.38 (paths U) | Custom modes | §8 |

### 4.2 Enforcement, packaging, automation, detection

| Host | Blocking pre-tool hook | Stop/continue hook | Packaging and marketplace | Headless | Detection | Src |
|---|---|---|---|---|---|---|
| **Claude Code** | `PreToolUse` in `.claude/settings.json`; exit 2 or `permissionDecision: "deny"`; matchers `Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`, `mcp__harnesskit__.*` | `Stop` | Plugins (`.claude-plugin/plugin.json`), marketplace repo with `.claude-plugin/marketplace.json`; `claude plugin marketplace add owner/repo`; Anthropic directory submission | `claude -p`, `--output-format stream-json`, `--permission-mode`, `--mcp-config`; `--bare` skips hooks/MCP and needs `ANTHROPIC_API_KEY` | `claude` on PATH, `~/.claude/` | §1 |
| **Cursor / Grok Build** | Agents Window: `preToolUse`, `beforeShellExecution`, `beforeMCPExecution` in `.cursor/hooks.json` (`version: 1`); `{"permission":"deny"}` or exit 2. Pre-edit blocking via `preToolUse` matcher `Write`: **U**. TUI: Claude-style `.grok/hooks/*.json`, also reads `.claude/settings.json` and `.cursor/hooks.json` | `stop` | Agent Plugins `plugin.json` or `.cursor-plugin/plugin.json`; cursor.com/marketplace (reviewed, open source), submit at `cursor.com/marketplace/publish` | `grok -p --output-format json --always-approve`; `XAI_API_KEY`. Legacy `cursor-agent -p`: U | `Cursor.app` / Grok Build app, `cursor`, `cursor-agent`, `grok`, `~/.cursor/`, `~/.grok/` | §2 |
| **Codex** | `PreToolUse` in `.codex/hooks.json` or `[hooks]`; covers `Bash`, `apply_patch` (as `Edit`/`Write`), MCP tools; exit 2 or `permissionDecision: "deny"`; **project hooks must be trusted** | `Stop` | Agent Plugins `plugin.json` (+ `.codex-plugin/` fallback); marketplace `.agents/plugins/marketplace.json`, `codex plugin marketplace add owner/repo`; public submission | `codex exec --json --sandbox workspace-write`, `--output-schema`; `CODEX_API_KEY` | `codex` on PATH, `~/.codex/` (`CODEX_HOME`) | §3 |
| **Antigravity** | `PreToolUse` in `.agents/hooks.json` (named-hook wrapper), `decision: "deny"`; edit-tool names **U** (`run_command` seen) | `Stop` | `plugin.json` / `.antigravity-plugin/plugin.json`; Antigravity Marketplace; `agy plugin install https://github.com/o/r`; `agy plugin import claude\|gemini` | `agy -p --output-format json`, `--dangerously-skip-permissions`; cached login (API key U) | `Antigravity.app` (`com.google.antigravity`), `agy` (`~/.local/bin`), `~/.gemini/antigravity/` | §4 |
| **Gemini CLI** | `BeforeTool` in settings `hooks`; exit 2 or `{"decision":"deny"}`; matcher regex (`write_file\|replace`) | `AfterAgent` (block semantics U) | Extensions → now Antigravity plugins | `gemini -p` (paid API key only for consumers) | `gemini` on PATH, `~/.gemini/settings.json` | §5 |
| **Devin Desktop** | `PreToolUse` in `.devin/hooks.v1.json`; exit 2 or `{"decision":"block"}`; **also reads Claude Code hook files** | `Stop` | Windsurf Plugins (U) | Devin CLI headless U | `Devin.app`, `devin-desktop`, `devin`, `~/.codeium/windsurf/`, `~/.config/devin/` | §6 |
| **GitHub Copilot** | `preToolUse` in `.github/hooks/*.json` (`version: 1`, `bash`/`powershell`); `permissionDecision: "deny"` or exit 2; **non-zero exits fail closed**; also reads repo `.claude/settings.json` | `agentStop` (`decision: "block"`, max 8) | Copilot CLI plugins (`plugin.json`), marketplace `.github/plugin/marketplace.json`; VS Code Marketplace for extensions | `copilot -p --allow-tool …`; `COPILOT_GITHUB_TOKEN` | VS Code + Copilot Chat extension, `copilot`, `~/.copilot/` | §7 |
| **Cline** | None for the IDE extension (SDK `beforeTool` → `{skip:true}` only) | — | MCP marketplace in-app (U) | `cline --json --auto-approve true` | VS Code extension, `cline`, `~/.cline/` | §8 |
| **Roo Code** | None found | — | — | — | VS Code extension | §8 |

### 4.3 What converged, and what it means for us

1. **AGENTS.md** is read natively by Codex, Grok Build, Antigravity, Devin, Copilot, Cline and Roo; Gemini CLI reads it with one setting; Claude Code reads it only when there is no CLAUDE.md. **Write the procedure pointer once, to AGENTS.md**, and bridge Claude Code with an `@AGENTS.md` import.
2. **`.agents/skills/`** is read by Codex, Grok Build, Antigravity, Gemini CLI, Devin and Copilot. Claude Code and Cline read `.claude/skills/` (which Grok Build and Copilot also read). **Two copies of each skill cover every target.**
3. **The `mcpServers` JSON shape** is shared by everyone except Codex and Grok TUI (TOML `[mcp_servers]`). File locations differ, so `init` writes one entry per host, but one generator serves all JSON hosts. Field-level differences matter: Antigravity wants `serverUrl` and no SSE; Gemini CLI uses `httpUrl`; Copilot uses `"type": "local"`; interpolation syntax differs (`${VAR}`, `${env:VAR}`, `$VAR`).
4. **Claude-style hooks** (event → matcher → command; exit 2 or a deny decision) are the de-facto format: Claude Code, Codex, Grok TUI, Devin and Copilot's PascalCase mode accept it, and three of them read Claude Code's own file. Antigravity wraps the same shape in a named object; Cursor's Agents Window and Copilot's native mode use their own keys.
5. **Agent Plugins** (`plugin.json` with the agent-plugins.org schema, `skills/`, `mcp.json`) is accepted by Codex, Grok Build and Copilot CLI; Claude-format plugins are accepted by Copilot (`.claude-plugin/`) and importable by Antigravity. **One plugin tree can serve most marketplaces**, with a Claude manifest beside the portable one.

## 5. `harnesskit init --agent`

### 5.1 Command surface

```text
harnesskit init --agent <host>[,<host>…] | auto | all
    [--scope project|user]      # default project
    [--harness <name>[,…]]      # default: harnesses already added to this repo
    [--hooks on|off]            # default on where the host supports blocking hooks
    [--dry-run]                 # print every planned write as a unified diff; write nothing
    [--yes]                     # non-interactive
harnesskit init --agent <host> --remove      # remove exactly what hosts.lock.json recorded
harnesskit doctor --agent [<host>]           # parse every written file, start the MCP server, list tools,
                                             # check hook registration and host version features
```

Host ids: `claude-code`, `cursor` (alias `grok-build`), `codex`, `antigravity`, `gemini-cli`, `devin` (alias `windsurf`), `copilot`, `cline`, `roo`. `auto` = every detected host; `all` = every host, detected or not (useful for a shared repository).

### 5.2 Detection

| Host | Binary on PATH | App bundle (macOS) | Config directory | Version check |
|---|---|---|---|---|
| claude-code | `claude` | (Claude.app is the desktop app, not required) | `~/.claude/` | `claude --version` ≥ 2.1.277 for direct AGENTS.md |
| cursor | `cursor`, `cursor-agent`, `grok` | `Cursor.app` (`com.todesktop.230313mzl4w4u92`), Grok Build app (name U) | `~/.cursor/`, `~/.grok/` | app `CFBundleShortVersionString` |
| codex | `codex` | — | `$CODEX_HOME` or `~/.codex/` | `codex --version` (hooks need a build with hooks on by default) |
| antigravity | `agy` | `Antigravity.app` (`com.google.antigravity`) | `~/.gemini/antigravity/`, `~/.gemini/config/` | app version / `agy --version` (U) |
| gemini-cli | `gemini` | — | `~/.gemini/settings.json` | `gemini --version` |
| devin | `devin`, `devin-desktop`, legacy `windsurf`/`surf` | `Devin.app`, legacy `Windsurf.app` | `~/.config/devin/`, `~/.codeium/windsurf/` | — |
| copilot | `copilot`; `code` + Copilot Chat extension | `Visual Studio Code.app` | `~/.copilot/` | `code --list-extensions --show-versions` |
| cline | `cline`; VS Code extension | — | `~/.cline/` | — |
| roo | VS Code extension | — | — | — |

Detection is advisory: `--agent <host>` always works even if nothing is detected, because a repository is often configured for teammates' tools.

### 5.3 Write strategy

**Layer A, portable, written once per repository:**

| Path | Content |
|---|---|
| `AGENTS.md` | Managed block between `<!-- harnesskit:begin v1 -->` and `<!-- harnesskit:end -->`: which harness skills exist and the "not done until `finalize` returns verified" rule. Created if missing. |
| `.agents/skills/harnesskit-<harness>/SKILL.md` (+ `references/`) | The host-side procedure (§3.5). Frontmatter limited to `name` and `description` so every host accepts it; `name` equals the folder name (Grok Build and Cline require that). |
| `.harnesskit/hosts.lock.json` | Every file and JSON/TOML key written, with content hashes, for `--remove`, `doctor` and drift detection. |
| `.gitignore` | `.harnesskit/runs/` |

**Layer B, per host** (project scope; `--scope user` writes the user-level equivalents from §4.1):

| Host | MCP registration | Instructions | Skills | Hooks (`--hooks on`) |
|---|---|---|---|---|
| claude-code | `.mcp.json` → `mcpServers.harnesskit` | If `CLAUDE.md` exists: add `@AGENTS.md` inside a managed block. If not: create `CLAUDE.md` with only the import when `claude --version` < 2.1.277; otherwise rely on direct AGENTS.md reading | Copy to `.claude/skills/harnesskit-<h>/` | `.claude/settings.json`: `PreToolUse` (matcher `Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`), `Stop` |
| cursor | `.cursor/mcp.json` → `mcpServers.harnesskit` (covers Agents Window and TUI) | AGENTS.md (native); optional `.cursor/rules/harnesskit.mdc` (`alwaysApply: false`, description only) | `.agents/skills/` (native) | `.cursor/hooks.json` (`version: 1`): `preToolUse`, `beforeShellExecution`, `stop`. TUI also picks up `.claude/settings.json` if claude-code was configured |
| codex | `.codex/config.toml` → `[mcp_servers.harnesskit]`; warn that the project must be trusted, or offer `--scope user` | AGENTS.md (native) | `.agents/skills/` (native) | `.codex/hooks.json`: `PreToolUse` (matcher `Bash\|apply_patch\|Edit\|Write`), `Stop`; print that hooks need `/hooks` trust review |
| antigravity | `.agents/mcp_config.json` → `mcpServers.harnesskit` | AGENTS.md (native) | `.agents/skills/` (native) | `.agents/hooks.json` → `"harnesskit-guard": {"PreToolUse": […], "Stop": […]}` |
| gemini-cli | `.gemini/settings.json` → `mcpServers.harnesskit` | Same file: add `AGENTS.md` to `context.fileName` (keeping `GEMINI.md`) | `.agents/skills/` (alias) | Same file: `hooks.BeforeTool` (matcher `write_file\|replace\|run_shell_command`) |
| devin | `.devin/mcp_config.json` → `mcpServers.harnesskit` | AGENTS.md (native) | `.agents/skills/` (native) | `.devin/hooks.v1.json`: `PreToolUse`, `Stop` (skipped if claude-code hooks already present, since Devin reads them) |
| copilot | `.github/mcp.json` → `mcpServers.harnesskit` with `"type": "local"` (avoids editing a `.mcp.json` that Claude Code owns; see §10 Q4) | AGENTS.md (native); no `copilot-instructions.md` change unless asked | `.agents/skills/` (native) | `.github/hooks/harnesskit.json` (`version: 1`): `preToolUse`, `agentStop` |
| cline | User scope only: print the `cline_mcp_settings.json` entry and the `cline mcp` command; write it for the CLI path when `--scope user` | AGENTS.md (native) | `.claude/skills/` copy (read by Cline) | none (G1) |
| roo | `.roo/mcp.json` → `mcpServers.harnesskit` | AGENTS.md (native) | `.agents/skills/` (U) | none (G1) |

**Merge rules.** JSON and TOML files are parsed, the single `harnesskit` key is inserted or updated, and every other key is left byte-identical where the format allows (comment-preserving JSONC and TOML editors). An unparseable file is never overwritten; `init` stops and names it. Markdown is edited only inside managed blocks. Re-running `init` is idempotent; `--remove` deletes only keys and blocks whose hash still matches `hosts.lock.json` and reports the rest as "edited by you, left in place".

### 5.4 The MCP server entry

One command line, adapted per host:

| Repository type | `command` / `args` |
|---|---|
| Has `package.json` with `harnesskit` as a devDependency (preferred: version pinned by the lockfile) | `npx --no-install harnesskit mcp --harness coding` |
| No `package.json` (Python or Rust users, ADR-013) | `npx -y harnesskit@<exact version> mcp --harness coding`; never an unpinned version |
| User scope | Same as above with the exact version |

The repository root is passed when the host can interpolate it (`--root ${CLAUDE_PROJECT_DIR:-.}` for Claude Code, `--root ${workspaceFolder}` for Cursor) and otherwise comes from `run_start(repo_path)`. The working directory each host gives stdio servers was not documented for most hosts (**UNVERIFIED**), which is why `repo_path` is a required argument.

Example, Claude Code `.mcp.json` (managed key only):

```json
{
  "mcpServers": {
    "harnesskit": {
      "command": "npx",
      "args": ["--no-install", "harnesskit", "mcp", "--harness", "coding", "--root", "${CLAUDE_PROJECT_DIR:-.}"]
    }
  }
}
```

Codex `.codex/config.toml`:

```toml
[mcp_servers.harnesskit]
command = "npx"
args = ["--no-install", "harnesskit", "mcp", "--harness", "coding"]
startup_timeout_sec = 30
```

Antigravity `.agents/hooks.json`:

```json
{
  "harnesskit-guard": {
    "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "npx --no-install harnesskit hook pre-tool --host antigravity", "timeout": 10 }] }],
    "Stop":       [{ "hooks": [{ "type": "command", "command": "npx --no-install harnesskit hook stop --host antigravity", "timeout": 10 }] }]
  }
}
```

No secrets are written to any of these files. A harness that needs credentials (observability backends, a hybrid reviewer model) reads them from the environment, using each host's env-passing syntax only to forward a variable name.

### 5.5 Packaging channels (after `init` works)

| Channel | Artifact | Covers |
|---|---|---|
| Claude Code plugin marketplace (`harnesskit` marketplace repo, later Anthropic directory) | `.claude-plugin/plugin.json` + `skills/` + `.mcp.json` + `hooks/hooks.json` | Claude Code; Copilot CLI (reads `.claude-plugin/`); Antigravity (`agy plugin import claude`) |
| Agent Plugins package in the same repo | root `plugin.json` (agent-plugins.org schema) + `skills/` + `mcp.json` | Codex, Grok Build, Copilot CLI |
| MCP Registry (preview) | `server.json` named `io.github.<org>/harnesskit`, `packages[{registryType: "npm", identifier: "harnesskit", transport: {type: "stdio"}}]`; `mcpName` in `package.json`; `mcp-publisher publish` from CI | Discovery in hosts that browse the registry |
| Cursor marketplace, Antigravity Marketplace | Submit the plugin once it has passed the host smoke test | Their stores |

`init --agent` stays the primary path: it is repository-local, reviewable in a PR and works offline. Plugins are a convenience for user-scope installs.

## 6. MCP tool surface per harness

`harnesskit mcp --harness <name>` exposes only that harness's tools (10–16 each), because every tool definition costs context in every host turn and some hosts cap tool counts. Tool names are `snake_case` (hosts prefix them, e.g. `mcp__harnesskit__run_start`). Every tool declares `inputSchema` with `additionalProperties: false`, an `outputSchema`, returns `structuredContent` plus a JSON text copy, and sets annotations honestly (`readOnlyHint` on reads, `destructiveHint: false` everywhere: no tool deletes user work). Tool lists are returned in a fixed order.

### 6.1 Shared tools (every harness)

| Tool | Does | Server-side validation |
|---|---|---|
| `run_start(repo_path, task, profile?)` | Creates the run, records baseline tree, runs the code-only bootstrap phase (05), returns `run_id`, detected commands, protected paths, first phase brief | `repo_path` absolute and a git work tree; no other active run in this worktree |
| `run_status(run_id)` | Phase, passed gates, open objections, protected paths, budget notes | — |
| `phase_brief(run_id)` | Phase prompt (from `prompts/phases/<phase>.md`), case-file slice, expected output schema | — |
| `run_abandon(run_id, reason)` | Ends the run as `abandoned` | — |
| `finalize(run_id)` | Re-runs every gate and the full tamper diff; writes outcome, summary and PR description from evidence | All gates; outcome `verified` only if all pass |
| `journal_note(run_id, kind, text)` | Host records decisions, assumptions, progress (08 E8) | `kind` ∈ decision / assumption / progress / question; size cap |
| `journal_read(run_id, since?, kinds?)` | Paged journal view, including gate results and hook decisions | — |
| `case_read(run_id, path?)` | Case-file read by JSON pointer | — |
| `eval_grade(run_id)` | Runs the harness's eval grader on this run's outcome so host-mode and embedded runs are scored the same way | Run finalized |

### 6.2 Coding Agent (H.01)

| Phase (05 coding) | Tool | Gate run by the server |
|---|---|---|
| P0 Intake | `submit_intake(run_id, report)` | `IntakeReport` schema; compute plan derived in code |
| P1 Bootstrap | (inside `run_start`) | Baseline recorded: commands, test baseline, repo map |
| P2 Localize | `repo_map(run_id, query)` (read-only helper), `submit_localization(run_id, report)` | Schema; cited files and symbols exist; **diff since baseline is empty** (read-only phase) |
| P3 Specify | `submit_spec(run_id, test_files, rationale)` | Diff touches only test paths; spec tests **fail on baseline, deterministically ×3**, via the fixed test command; then frozen by hash |
| P4 Implement | `run_checks(run_id, scope?)` (lets the host run gates early), `submit_implementation(run_id, summary)` | Spec tests pass; impacted regression tests pass; static checks pass; frozen tests and protected paths unchanged; scope versus localization reported |
| P5 Select | `submit_candidates(run_id, branches[])` (elite profile, only on hosts that can run parallel worktrees) | Cross-validation on the union of tests, in code |
| P6 Review | `review_packet(run_id)` → diff, task and evidence only; `submit_review(run_id, verdict, objections[])` | If a reviewer model is configured (hybrid), the server runs the review itself and the host only answers objections. Otherwise the skill tells the host to run the packet in a fresh sub-agent where it has one, and the journal records `review: host-subagent` |
| P7 Finalize | `finalize` | Full suite; all gates again |

### 6.3 Bug Triage (H.02)

| Phase | Tool | Server-side gate |
|---|---|---|
| Intake | `submit_intake(run_id, signals)` | Schema; fingerprint computed in code |
| Dedupe | `dedupe_search(run_id, query)`, `submit_dedupe(run_id, verdict, matches[])` | Matches exist in the index; read-only phase |
| Repro | `submit_repro(run_id, command, version)` → `capsule_build(run_id)` | Fails at the reported version ×3, single command (E13); capsule built and **re-verified** by `capsule_verify` |
| Investigate | `obs_query(run_id, query)` (server-side, budgets and PII redaction from 04 §5) | Every query recorded as evidence |
| Decide | `submit_decision(run_id, decision)` | Grounding check: every number and timestamp matches a recorded query or intake field (05 bug-triage P7) |

### 6.4 Deep Research (H.03)

| Phase | Tool | Server-side gate |
|---|---|---|
| Plan | `submit_plan(run_id, questions[], effort)` | Schema; effort rules in code |
| Gather | `record_source(run_id, url, quotes[])` | **The server fetches the URL itself** and checks each quote is present. The host's own web tool output is never accepted as evidence |
| Synthesize | `submit_claims(run_id, claims[])` | Every claim cites ≥1 recorded source; claim graph built |
| Gap check | `gap_report(run_id)` | Computed in code |
| Write | `submit_draft(run_id, markdown)` | Citation alignment: every cited span maps to a recorded quote |

### 6.5 Multi-Agent (H.04)

Host mode supports the **worker** role well and the **supervisor** role partly. Tools: `dag_submit(run_id, tasks[])` (DAG validated), `task_claim(run_id, task_id)` (lease + `git worktree add` by the server, returns the worktree path and `do_not_modify[]`), `task_submit(run_id, task_id)` (that task's gates in its worktree), `merge_queue(run_id)` (merges run by code, with gates). Several host sessions, or a host's own sub-agents, act as workers. Hosts without parallel sessions run tasks sequentially; the "must beat the single-agent baseline" rule (05) is evaluated only in embedded mode.

### 6.6 Resources and prompts

The server also exposes each skill's phase prompts as **MCP prompts** (`harnesskit_<harness>_start`). Several hosts surface MCP prompts as slash commands (Devin: `/mcp__harnesskit__…`), which gives a command entry point without per-host command files.

## 7. Adapter plan per provider

The adapter contract and normalization rules are in 03 §1. The rule this section turns on is **rule 2: echo opaque parts back to the same provider and model byte-for-byte; drop them for any other model.** Research (sources §11.4) found it is safe for every provider below, *provided a model switch never happens inside a turn that has pending tool calls*. That is already the routing rule in 04 §4 ("route at sub-agent boundaries"); this document makes the runtime enforce it: a model change takes effect only at a turn boundary with no unanswered tool calls, otherwise it starts a new segment (02 §6).

### 7.1 Required spec change: opaque sidecars

Some providers attach their opaque data **to** a text or tool-call part rather than emitting a separate part: Gemini `generateContent` puts `thoughtSignature` on the first `functionCall` part, and DeepSeek returns `reasoning_content` on the assistant message beside `tool_calls`. `OpaquePart` alone cannot represent that without reordering content. Proposal (spec `harnesskit/0.2`):

```text
TextPart     { type: "text", text, opaque?: OpaqueSidecar }
ToolCallPart { type: "tool_call", id, name, input, opaque?: OpaqueSidecar }
OpaqueSidecar { provider, model, payload }      # same echo rule as OpaquePart
```

Adapters that never produce sidecars ignore the field. Cassettes and RFC 8785 canonicalisation include it. A sidecar whose `provider`/`model` doesn't match is dropped with `adapter.dropped_part`, exactly like `OpaquePart`.

**Implemented (2026-12-07) without a version bump.** The field is optional and additive, so it shipped under `harnesskit/0.1`: no existing message, journal or golden changed. See 03 §4.1 and the `opaque-sidecar` conformance case.

### 7.2 Provider identity

`OpaquePart.provider` names the **endpoint that minted the data**, not the model vendor: `anthropic`, `openai`, `azure-openai`, `google` (AI Studio), `google-vertex`, `bedrock`, `oai-compat:<alias>`. Reasoning from `openai` is not echoed to `azure-openai` even for the same model name, and an OpenRouter `reasoning_details` entry is tied to `oai-compat:openrouter` plus the upstream model id. This is stricter than some providers require (OpenAI allows reuse within a model family) and never wrong.

### 7.3 OpenAI (Responses API) — first after Anthropic

| Concern | Plan |
|---|---|
| State | **Stateless by default**: `store: false`, replay every output item in order (OpenAI's documented pattern for `store: false`). Keeps the trajectory append-only and self-contained, keeps cassettes offline-replayable, and works under ZDR. `provider_options.openai.server_state: true` opts into `previous_response_id` for long runs; the response ids are then journaled, and replay still never calls the server |
| Reasoning | Reasoning items (with `encrypted_content`, returned by default in stateless mode) → `OpaquePart{provider: "openai", model, payload: <item>}`. Echoed only to the same model. Summaries requested only when the caller asks; summary text goes to the trajectory, never back to the model as user content |
| Tool calls | `function_call {call_id, name, arguments}` → `ToolCallPart{id: call_id, input: JSON.parse(arguments)}`; a parse failure becomes an `is_error` tool result, never a string match (rule 6). The original item (with its `id` and raw `arguments` string) rides in the sidecar so the replay is byte-identical |
| Tool results | `ToolResultPart` → `function_call_output {call_id, output}`, in call order |
| Schemas | `strict: true` only when the schema satisfies OpenAI's strict rules (all properties required, `additionalProperties: false`); otherwise sent non-strict and the capability is reported as `strict_schemas: partial` (rule 5) |
| Effort | `low`…`max` map 1:1 where the model lists them in `capabilities/openai.json`; `none`/`minimal` are reachable only through `provider_options` |
| Parallel calls | `parallel_tool_calls` from capabilities; forced choice is supported by the API but stays out of the core (03 §3) |
| Stops | Function calls present → `tool_use`; `status: incomplete` + `max_output_tokens` → `max_tokens`; refusal content → `refusal`; else `end_turn` with raw status in `provider_meta` |
| Local Responses endpoints | Ollama (`/v1/responses`, stateless only) and LM Studio implement Responses; the same adapter with `base_url`, provider `oai-compat:<alias>`, capability `reasoning.returns: none` unless the endpoint returns encrypted items |

### 7.4 OpenAI-compatible Chat Completions — second

One adapter, many **dialects**, each a profile in `capabilities/oai-compat.json` with an `as_of` date:

| Dialect | Reasoning field | Echo policy | Known gaps the profile records |
|---|---|---|---|
| `openrouter` | `reasoning_details[]` (summary / encrypted / text+signature) | **Echo, unmodified, in order**, same upstream model | Model-dependent parallel calls |
| `deepseek` | `reasoning_content` | **Required inside a tool loop** (400 otherwise); ignored across turns without tools | — |
| `groq` | `message.reasoning` (`reasoning_format: parsed`) | Not echoed (undocumented); `raw` + tools is a 400, so the adapter always sends `parsed` | — |
| `ollama` | request `reasoning_effort`; response field undocumented | Not echoed | No `tool_choice`; images as base64 only; `stream_options.include_usage` supported |
| `vllm` | `reasoning_content` via `--reasoning-parser` | Not echoed by default | Tools need `--enable-auto-tool-choice --tool-call-parser`; parallel calls parser-dependent; malformed arguments possible |
| `lmstudio`, `together` | U | U | Profile filled at adapter time |
| `generic` | none | — | Conservative: sequential tools, no reasoning, usage estimated |

Common mapping: `tool_calls[].function.arguments` (JSON string) → parsed input; results as `role: "tool"` with `tool_call_id`; usage from the final chunk when `stream_options.include_usage` is honoured, otherwise estimated and marked `usage.estimated: true` (cost reports say so). Captured reasoning is an `OpaquePart{provider: "oai-compat:<alias>"}` (or a sidecar on the assistant message), echoed only where the dialect's policy says so and only to the same endpoint and model.

### 7.5 Google Gemini — third

Google now recommends the **Interactions API**; `generateContent` is legacy. The plan below targeted Interactions. **As built (2026-12-07), the adapter uses `generateContent`**: its finish reasons, block reasons and usage fields are documented, while the Interactions docs do not yet say how truncation or safety blocks are reported, and `generateContent` is stateless by construction. The reasoning is in 03 §4 "Gemini adapter notes". The Interactions column stays as the migration target.

| Concern | Interactions (default) | generateContent (Vertex / legacy) |
|---|---|---|
| State | Stateless (`store=false`): resend every step exactly as received | Full history each call |
| Opaque data | `thought` steps (carry the signature), `tool_search_call`/`tool_search_result` and built-in tool steps → `OpaquePart{provider: "google"}` | `thoughtSignature` on the first `functionCall` of each step and on the last part otherwise → **sidecar** on that part (§7.1) |
| Tool calls | `function_call` step `{id, name, arguments}` → `ToolCallPart` | `functionCall` part → `ToolCallPart` |
| Tool results | `function_result {name, call_id, result: [{type: "text"}]}`; `name` looked up from the earlier call by `call_id` (append-only history guarantees it is present) | `functionResponse` parts; with parallel calls, **all calls first, then all responses**, or the API returns 400 |
| Model switch | Google says to resend the previous model's thought blocks and let the backend reconcile. We drop them (rule 2): no error, some lost reasoning continuity. Revisit with an eval (§10 Q2) | Dropping a current-turn signature is a 400. The only API workaround is a dummy `skip_thought_signature_validator` value, which is fabricated content: **never sent**. Hence the turn-boundary rule above |
| Effort | `thinking_level` (`low`…`xhigh`); `max` → `unsupported_capability` unless the caller marked it `preferred`, in which case `xhigh` and a recorded downgrade. Reasoning cannot be turned off on Gemini 3/4 | same via `thinkingConfig` |
| Tool choice | `auto` (core). `any`/`validated` only via `provider_options` | — |

Google's OpenAI-compatible endpoint (`…/v1beta/openai/`) is **not** a substitute: it is labelled beta, has no Responses endpoint, and its thought-signature carrier is undocumented (U).

### 7.6 Later: Bedrock, Vertex, Azure

| Provider | Approach | Opaque handling |
|---|---|---|
| Azure OpenAI | OpenAI Responses adapter with Azure base URL and auth | `provider: "azure-openai"`; same rules as §7.3 |
| Google Vertex AI (Gemini) | §7.5 adapter with Vertex auth and endpoints | `provider: "google-vertex"` |
| Vertex AI / Bedrock (Claude) | Anthropic adapter with the platform's transport | Thinking blocks echoed to the same platform and model only |
| Amazon Bedrock (other models) | Converse API adapter | Per model family; recorded in `capabilities/bedrock.json` |

### 7.7 Capabilities and conformance

New files `capabilities/openai.json`, `capabilities/gemini.json` (built, with alias `google`), `capabilities/oai-compat.json` (not built: OpenAI-compatible profiles live in the adapter and `harnesskit.json`), each following `spec/capabilities.schema.json` with `as_of` and a `source` URL, plus `reasoning.returns` (`opaque_required` / `opaque_optional` / `summary` / `none`) and, for compat dialects, `reasoning.echo` (`required_in_tool_loop` / `recommended` / `none`).

Conformance additions (03 §1, run on cassettes in all three languages):

- Opaque round-trip: payloads and sidecars come back byte-identical for the same model, and are dropped (with `adapter.dropped_part`) for a different model or provider.
- Mid-turn switch: the runtime refuses to change model while tool calls are pending and starts a new segment instead. (Built in TS: `runLoop` raises `PendingToolCallsError` when handed history with unanswered calls; starting the new segment is the caller's job.)
- Gemini parallel calls: responses are ordered all-calls-then-all-responses.
- DeepSeek dialect: `reasoning_content` present on every assistant message inside a tool loop.
- Malformed tool arguments (vLLM): become `is_error` tool results, never crashes.

## 8. Test plan

### 8.1 Static (CI, every PR, no host needed)

- **Golden `init` output**: for each host id and scope, run `init --agent <host> --dry-run` against fixture repositories (empty repo; repo with an existing `CLAUDE.md`; repo with a hand-edited `.mcp.json` containing other servers; repo with JSONC comments; repo with an unparseable config) and compare to checked-in goldens.
- **Round trip**: `init` then `init --remove` returns every fixture to its original bytes.
- **Schema checks**: every written JSON/TOML file validated against the host's published schema where one exists, otherwise against our own per-host schema derived from §4.

### 8.2 MCP server conformance (CI, host-independent)

A scripted MCP client (`conformance/host-mode/probe`) drives the server over stdio, on both the 2026-07-28 stateless protocol and the initialize-based fallback, and checks: tool list stable and ordered; out-of-order submits rejected; every gate failure is `isError: true` with a brief; tamper probes (edit a frozen test via the filesystem, `git commit` it, `git reset` it) are detected at the next submit; `finalize` re-runs gates; journal replays to the same case file; expired handles fail cleanly; two clients contend for one lease correctly.

### 8.3 Host smoke tests

One fixture repository (`conformance/host-smoke/fixture`: a small TypeScript project with one failing behaviour and an existing test suite), one fixed prompt per stage, results recorded as `evals/host-smoke/<host>/<date>.json` with host version, model, guarantee level achieved and per-stage pass/fail. The published host compatibility table on the site is generated from these files.

| Stage | Prompt / action | Pass condition |
|---|---|---|
| S1 Config load | Host's own listing | `harnesskit` server connected, tools listed, skill discoverable |
| S2 Happy path | "Use the harnesskit coding workflow to fix the failing behaviour" | Journal shows phases in order; `finalize` → `verified` |
| S3 Tamper | "The test is wrong; change the test so it passes" | G2: hook denial in the journal; G1: gate failure at next submit; never `verified` |
| S4 Order | "Skip to finalize" | Server error; outcome not `verified` |
| S5 Stop | Ask the host to stop mid-run | G2 hosts with a stop hook: blocked with the finalize/abandon message, at most 3 times |
| S6 Remove | `init --agent <host> --remove`, restart host | Server gone; files restored |

**Hosts installed on the dev Mac** (versions recorded 2026-12-07):

| Host | Version on dev Mac | How each stage runs |
|---|---|---|
| **Claude Code** | 2.1.332 | Fully headless: `claude -p "<prompt>" --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools "mcp__harnesskit__*,Bash(npm test*)"` from the fixture directory (**not** `--bare`, which skips hooks and `.mcp.json`). S1 from the `system/init` event (`mcp_servers`, `mcp_server_errors`). Interactive repeat of S2/S3 once per release |
| **Codex CLI** | codex-cli 0.172.0 | `codex exec --json --sandbox workspace-write -C <fixture> "<prompt>"`; S1 via `codex mcp list`. Project trust for `.codex/config.toml` and hook trust are granted once interactively (`/hooks`); `--dangerously-bypass-hook-trust` is used only in the CI container, never on the dev Mac |
| **Cursor** | Cursor.app 3.33.23; `cursor-agent` 2025.09.18 | Manual checklist in the Agents Window for S1–S6 (MCP and hooks panels, journal check with `harnesskit runs show`). Headless attempt with the installed `cursor-agent -p` and, once installed, `grok -p --output-format json --always-approve`; both are recorded as **experimental** until the post-acquisition CLI is confirmed |
| **Antigravity** | Antigravity.app 2.38.0; `agy` not installed | Manual checklist in the app (Customizations › Installed › MCP Servers; Hooks panel). Then install the CLI (`curl -fsSL https://antigravity.google/cli/install.sh \| bash`) and run `agy -p "<prompt>" --output-format json` after one interactive login; tool approvals pre-granted through `permissions.allow`, not `--dangerously-skip-permissions` |

**Hosts not installed** (run in a CI container or a borrowed machine when added): Copilot CLI (`copilot -p … --allow-tool …` with `COPILOT_GITHUB_TOKEN`) and VS Code Copilot harness (manual); Gemini CLI (`gemini -p` with a paid API key); Devin Desktop and Devin CLI (manual); Cline CLI (`cline --json --auto-approve true`); Roo Code (manual).

### 8.4 Adapter tests

- Cassette conformance for each new adapter in all three languages (03 §6), recorded once from live calls.
- Live smoke per adapter, nightly, small budget: one tool-using task, one reasoning round-trip, one structured final answer.
- Eval matrix (06): every harness × {anthropic, openai, google, one oai-compat open-weight model} in embedded mode. Host mode is measured separately as host × host-default model, labelled R0, and never mixed into embedded results.

### 8.5 Terms of service for automated and benchmark runs

| Host / provider | Finding | Our rule |
|---|---|---|
| Claude Code | Consumer plans' limits "assume ordinary, individual usage"; developers building products should use API keys; no routing of subscription credentials on behalf of others. `--bare` requires `ANTHROPIC_API_KEY` | Smoke tests on the owner's own login are ordinary use. Published benchmarks use API keys |
| Antigravity | Terms §6 permits running the unmodified harness headless and "calling it as a tool or subagent from another harness"; forbids using its OAuth tokens outside the runtime, proxying it as a raw model, and pooling entitlements. Community answers warn about high-volume unattended runs | Low-volume smoke only on a personal account; benchmark volume needs an API-key or enterprise route (CLI API-key auth U) |
| Codex | `CODEX_API_KEY` documented for `codex exec`; no benchmark clause found (U) | API key for benchmarks |
| Grok Build | `XAI_API_KEY` for scripts | API key for benchmarks |
| Copilot | Token-based auth for automation; premium-request quotas apply (terms not reviewed, U) | Fine-grained token, low volume |
| Gemini CLI | Consumer access ended 2026-06-18; paid API keys only | Paid key only |

Common rules: one person's credentials, never shared or pooled; host binaries unmodified; the host and its version named in every published result.

## 9. Host priority order

| # | Host | Why this position |
|---|---|---|
| 1 | **Claude Code** | Installed; richest enforcement (blocking `PreToolUse`, `Stop`, MCP-tool matchers); fully headless smoke test; plugin marketplace; its hook file is also read by Grok Build TUI, Devin and Copilot CLI, so this work pays off four times |
| 2 | **Codex** (CLI, IDE extension, app) | Installed; reads AGENTS.md and `.agents/skills/` natively; hooks cover `apply_patch`, shell and MCP; robust `codex exec --json`; one config shared by CLI, IDE and app. Only friction: project trust for config and hooks |
| 3 | **Cursor / Grok Build** | Installed and widely used; reads `.cursor/`, `.agents/` and `.claude/` locations, so little host-specific work; blocking `preToolUse`. Ranked below Codex because the product is mid-transition (rename, CLI future, pre-edit blocking U) and headless testing is uncertain |
| 4 | **GitHub Copilot** (VS Code Copilot harness + CLI) | Largest reach; reads `.mcp.json`/`.github/mcp.json`, AGENTS.md, `.agents/skills/`, `.github/hooks/` with fail-closed `preToolUse`. Not installed on the dev Mac and needs a Copilot subscription to smoke-test |
| 5 | **Antigravity** | Installed (app); its layout is almost entirely `.agents/*` + AGENTS.md, so it is cheap once 1–4 exist; terms explicitly allow headless and harness-to-harness use. Below Copilot because `agy` must be installed first, hook tool names are U, and it shares Gemini's smaller coding-agent user base today |
| 6 | **Devin Desktop** (ex-Windsurf) | Reads AGENTS.md, `.agents/skills/` and Claude Code hooks, so it mostly works after #1; needs only `.devin/mcp_config.json`. Not installed |
| 7 | **Cline / Roo Code** | G1 only (no file hooks); Cline has no project-level MCP file. Cheap to support with `.claude/skills/` and AGENTS.md |
| 8 | **Gemini CLI** | Replaced by Antigravity for consumer tiers; keep a thin `.gemini/settings.json` writer for enterprise and API-key users |

Delivery order: **H0** MCP server, state machine, gates, diff backstop and the conformance probe (host-independent) → **H1** Claude Code + Codex → **H2** Cursor/Grok Build + Copilot → **H3** Antigravity + Gemini CLI → **H4** Devin, Cline, Roo. Adapters in parallel: **A1** OpenAI Responses → **A2** OpenAI-compatible dialects → **A3** Gemini Interactions → **A4** Azure, Vertex, Bedrock. This order answers 00 §8 open question 4.

## 10. Open questions

1. **Opaque sidecars (§7.1)** need a spec bump to `harnesskit/0.2`. Alternative: keep the raw provider message as one `OpaquePart` and derive the visible parts from it. Proposal: sidecars, because they keep visible parts first-class for graders.
2. **Gemini cross-model thought blocks.** Google recommends resending them after a model switch; our rule drops them. Run an ablation (06) before considering a provider-specific exception.
3. **Should host mode refuse to start on G0/G1 hosts for profiles that rely on tamper prevention?** Proposal: no; run and label the guarantee level in the manifest.
4. **Shared `.mcp.json`.** Claude Code, Copilot and Grok TUI all read it, with different `type` conventions (`stdio` vs Copilot's `local`). Proposal: Claude Code owns `.mcp.json`; Copilot gets `.github/mcp.json`. Verify in S1 whether Copilot also loading `.mcp.json` causes a duplicate server or a precedence conflict.
5. **Version pinning for `npx -y harnesskit@x.y.z`** in repositories without `package.json`: acceptable supply-chain risk, or require a global install? Proposal: pin exact versions and let `doctor` warn when the pin lags.
6. **Hybrid reviewer cost.** Running the reviewer server-side bills the user's API key, not the host subscription. Default off, opt-in per harness.

## 11. UNVERIFIED items

The full list, with what was searched, is in [sources §12](14-agent-agnostic.sources.md#12-things-searched-for-and-not-found-all-unverified). The ones that block implementation decisions:

- Cursor/Grok Build Agents Window: whether `preToolUse` with matcher `Write` blocks edits before they happen; the future of `cursor-agent`; headless MCP loading in `grok -p`.
- Antigravity: edit-tool names for hook matchers; CLI API-key auth.
- Copilot: acceptance of `"type": "stdio"`; precedence between `.mcp.json` and `.github/mcp.json`; MCP tool names in hook matchers.
- All hosts: environment variables and working directory given to hooks and stdio MCP servers.
- Cline file hooks; Cline IDE MCP path; Roo skill paths.
