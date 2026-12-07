import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CLI, TASK, cleanup, cli, fixtureRepo, tempDir } from "./helpers.ts";

/*
 * Host mode from the CLI: `serve`, `hook pre-tool` and `init --agent`
 * (doc 14 §3–5, doc 16 §3.9).
 */

/** PATH without the developer's own agent CLIs (often installed next to node), so detection and `claude --version` are deterministic. */
const NODE_BIN = tempDir("nodebin");
symlinkSync(process.execPath, join(NODE_BIN, "node"));
const BARE_PATH = [NODE_BIN, "/usr/bin", "/bin"].join(":");
const LAUNCHER = `node ${CLI}`;
const env = (extra: Record<string, string> = {}) => ({ PATH: BARE_PATH, HOME: tempDir("home"), HARNESSKIT_APP_DIRS: "", ...extra });

const files = (root: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d).sort()) {
      if (n === ".git" && rel === "") continue;
      const p = join(d, n);
      try {
        readdirSync(p);
        walk(p, `${rel}${n}/`);
      } catch {
        out.push(`${rel}${n}`);
      }
    }
  };
  walk(root, "");
  return out;
};

test("help --json lists serve, hook pre-tool and the init --agent flags", () => {
  const doc = JSON.parse(cli(["help", "--json"]).stdout);
  const names = doc.commands.map((c: { name: string }) => c.name);
  assert.ok(names.includes("serve") && names.includes("hook"));
  const serve = doc.commands.find((c: { name: string }) => c.name === "serve");
  assert.deepEqual(serve.flags.map((f: { name: string }) => f.name), ["stdio", "http", "host", "root"]);
  const hook = doc.commands.find((c: { name: string }) => c.name === "hook");
  assert.deepEqual(hook.subcommands.map((s: { path: string }) => s.path), ["hook pre-tool"]);
  assert.deepEqual(hook.subcommands[0].flags.find((f: { name: string }) => f.name === "host").choices, ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"]);
  const init = doc.commands.find((c: { name: string }) => c.name === "init");
  for (const f of ["agent", "harness", "remove", "dry-run", "launcher"]) assert.ok(init.flags.some((x: { name: string }) => x.name === f), `init --${f}`);
  assert.ok(doc.environment.some((e: { name: string }) => e.name === "HARNESSKIT_MCP_TOKEN"));
});

test("init --agent: dry run, write, idempotent re-run, remove", () => {
  const repo = fixtureRepo();
  const before = files(repo);

  const dry = cli(["init", "--agent", "claude-code,codex", "--launcher", LAUNCHER, "--dry-run"], { cwd: repo, env: env() });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /\+\+\+ b\/\.mcp\.json/);
  assert.match(dry.stdout, /\+\[mcp_servers\.harnesskit\]/);
  assert.match(dry.stdout, /\+@AGENTS\.md/);
  assert.deepEqual(files(repo), before, "a dry run writes nothing");

  const wrote = cli(["init", "--agent", "claude-code", "--agent", "codex", "--launcher", LAUNCHER, "--json"], { cwd: repo, env: env() });
  assert.equal(wrote.code, 0, wrote.stderr);
  const out = JSON.parse(wrote.stdout);
  assert.deepEqual(out.hosts, ["claude-code", "codex"]);
  assert.deepEqual(out.harnesses, ["coding", "triage", "research", "multi"]);
  const paths = out.changes.map((c: { path: string; action: string }) => `${c.action} ${c.path}`);
  for (const p of ["created .mcp.json", "created .claude/settings.json", "created .codex/config.toml", "created .codex/hooks.json", "created AGENTS.md", "created CLAUDE.md"]) assert.ok(paths.includes(p), p);
  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.harnesskit, { command: "node", args: [CLI, "serve", "--stdio", "--root", "${CLAUDE_PROJECT_DIR:-.}"] });
  assert.match(readFileSync(join(repo, ".claude/settings.json"), "utf8"), new RegExp(`"command": "node ${CLI.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} hook pre-tool --host claude-code"`));
  assert.ok(out.notes.some((n: string) => /trusted projects/.test(n)), "the Codex trust note");

  const again = JSON.parse(cli(["init", "--agent", "claude-code,codex", "--launcher", LAUNCHER, "--json"], { cwd: repo, env: env() }).stdout);
  assert.deepEqual(again.changes, [], "re-running changes nothing");

  const human = cli(["init", "--agent", "codex", "--launcher", LAUNCHER], { cwd: repo, env: env() });
  assert.match(human.stdout + human.stderr, /already up to date/);

  const removed = cli(["init", "--agent", "claude-code,codex", "--remove"], { cwd: repo, env: env() });
  assert.equal(removed.code, 0, removed.stderr);
  assert.match(removed.stdout + removed.stderr, /removed \.mcp\.json/);
  assert.deepEqual(files(repo), before, "remove restores the repository");
  cleanup(repo);
});

test("init --agent: auto detects hosts; unknown hosts and stray flags are usage errors", () => {
  const repo = fixtureRepo();
  const bin = tempDir("bin");
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho codex-cli 0.172.0\n");
  chmodSync(join(bin, "codex"), 0o755);
  const auto = cli(["init", "--agent", "auto", "--launcher", LAUNCHER, "--json"], { cwd: repo, env: env({ PATH: `${bin}:${BARE_PATH}` }) });
  assert.equal(auto.code, 0, auto.stderr);
  assert.deepEqual(JSON.parse(auto.stdout).hosts, ["codex"]);
  assert.ok(existsSync(join(repo, ".codex/config.toml")));

  const none = cli(["init", "--agent", "auto"], { cwd: tempDir("empty"), env: env() });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /No agent host detected/);
  const bad = cli(["init", "--agent", "claude-cod"], { cwd: repo, env: env() });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Unknown agent host "claude-cod"/);
  assert.match(bad.stderr, /claude-code/);
  const harness = cli(["init", "--agent", "codex", "--harness", "nope"], { cwd: repo, env: env() });
  assert.equal(harness.code, 2);
  assert.match(harness.stderr, /Unknown harness "nope"/);
  const stray = cli(["init", "--remove"], { cwd: repo, env: env() });
  assert.equal(stray.code, 2);
  assert.match(stray.stderr, /--remove needs --agent/);
  cleanup(repo, bin);
});

test("hook pre-tool: no active run is no decision; unknown host is a usage error", () => {
  const repo = fixtureRepo();
  const payload = JSON.stringify({ cwd: repo, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(repo, "src/math.js") } });
  const r = cli(["hook", "pre-tool", "--host", "claude-code"], { cwd: repo, input: payload });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "");
  const bad = cli(["hook", "pre-tool", "--host", "emacs"], { cwd: repo, input: payload });
  assert.equal(bad.code, 2);
  cleanup(repo);
});

test("serve --stdio and hook pre-tool, end to end", async () => {
  const repo = fixtureRepo();
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "serve", "--stdio", "--root", repo], cwd: tempDir("elsewhere"), stderr: "pipe" });
  const client = new Client({ name: "cli-test", version: "0.0.0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.deepEqual(tools, ["hk_open", "hk_status", "hk_call_tool", "hk_submit", "hk_verify", "hk_finish"]);
  const opened = (await client.callTool({ name: "hk_open", arguments: { harness: "coding", input: { task: TASK }, run_id: "e2e" } })) as unknown as { isError?: boolean; structuredContent: { phase: string } };
  assert.equal(opened.isError, undefined);
  assert.equal(opened.structuredContent.phase, "intake");
  assert.equal(JSON.parse(readFileSync(join(repo, ".harness/active.json"), "utf8")).run_id, "e2e");

  // The host's own Edit in the read-only intake phase is denied by the hook, in Claude Code's format.
  const edit = JSON.stringify({ session_id: "s", cwd: repo, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(repo, "src/math.js"), old_string: "-", new_string: "+" } });
  const denied = cli(["hook", "pre-tool", "--host", "claude-code"], { cwd: repo, input: edit });
  assert.equal(denied.code, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, "deny");
  // Codex answers with exit 2.
  const codex = cli(["hook", "pre-tool", "--host", "codex"], { cwd: repo, input: JSON.stringify({ cwd: repo, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: ["bash", "-lc", "echo x > src/math.js"] } }) });
  assert.equal(codex.code, 2);
  assert.match(codex.stderr, /intake phase is read-only/);

  const fin = (await client.callTool({ name: "hk_finish", arguments: { run_id: "e2e", request_id: "f" } })) as unknown as { structuredContent: { state: string } };
  assert.equal(fin.structuredContent.state, "abandoned");
  assert.equal(cli(["hook", "pre-tool", "--host", "claude-code"], { cwd: repo, input: edit }).stdout, "", "no active run after finish");
  await client.close();
  cleanup(repo);
});

test("serve --http binds to 127.0.0.1 and serves the same tools", async () => {
  const repo = fixtureRepo();
  const child = spawn(process.execPath, [CLI, "serve", "--http", "0", "--root", repo], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  const url = await new Promise<string>((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      const m = /(http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(err);
      if (m) resolve(m[1]!);
    });
    child.on("exit", () => reject(new Error(`serve exited: ${err}`)));
  });
  const client = new Client({ name: "cli-http", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  assert.equal((await client.listTools()).tools.length, 6);
  await client.close();
  child.kill("SIGINT");
  await new Promise((r) => child.on("exit", r));
  const exposed = spawn(process.execPath, [CLI, "serve", "--http", "0", "--host", "0.0.0.0", "--root", repo], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HARNESSKIT_MCP_TOKEN: "", NO_COLOR: "1" } });
  let stderr = "";
  exposed.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const code = await new Promise<number | null>((r) => exposed.on("exit", r));
  assert.equal(code, 1);
  assert.match(stderr, /HARNESSKIT_MCP_TOKEN/);
  cleanup(repo);
});
