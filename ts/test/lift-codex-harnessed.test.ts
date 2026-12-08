import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CliAgent, harnessPrompt } from "../src/evals/lift/agents/cli.ts";
import { SwtBenchLite } from "../src/evals/external/swtbench.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A fake `codex` that records its argv and writes a harness journal with one blocked and one passed gate. */
function fakeCodex(): string {
  const dir = tmp("hk-fake-codex-");
  const bin = join(dir, "codex");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.0.0-fake"; exit 0; fi
printf '%s\\0' "$@" > "$PWD/.argv"
mkdir -p "$PWD/.harness/runs/coding-x"
printf '%s\\n' '{"v":"harnesskit/0.1","run_id":"coding-x","seq":0,"ts":"t","type":"verify.result","data":{"phase":"specify","gate":"spec","pass":false}}' '{"v":"harnesskit/0.1","run_id":"coding-x","seq":1,"ts":"t","type":"verify.result","data":{"phase":"specify","gate":"spec","pass":true}}' > "$PWD/.harness/runs/coding-x/journal.jsonl"
echo '{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":0,"output_tokens":2}}'
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function repo(): string {
  const ws = tmp("hk-ws-");
  writeFileSync(join(ws, "a.py"), "x = 1\n");
  execSync("git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm base", { cwd: ws });
  return ws;
}

const harness = { name: "coding", input: { stopAfter: "specify" } };

test("codex harnessed: MCP server via -c overrides before the prompt, hook trust bypass, skills and AGENTS.md in the workspace, hk_open instruction", async () => {
  const ws = repo();
  const runDir = tmp("hk-run-");
  const agent = new CliAgent({ id: "codex-cli", cli: "codex", bin: fakeCodex() });
  await agent.check("harnessed", "openai:gpt-x");
  const out = await agent.run({ task: { id: "t1", prompt: "Write a failing test for the issue.", meta: {} }, workspace: ws, condition: "harnessed", model: "openai:gpt-x", seed: 1, runDir, timeoutMs: 30_000, harness });
  const argv = readFileSync(join(ws, ".argv"), "utf8").split("\0").slice(0, -1);
  const prompt = argv.at(-1)!;
  const mcpCmd = argv.indexOf("mcp_servers.harnesskit.command=" + JSON.stringify(process.execPath));
  assert.ok(mcpCmd > 0 && argv[mcpCmd - 1] === "-c", argv.join(" | "));
  assert.ok(argv.some((a) => a.startsWith("mcp_servers.harnesskit.args=") && a.includes('"serve"') && a.includes('"--stdio"') && a.includes(JSON.stringify(ws))));
  assert.ok(argv.includes("--dangerously-bypass-hook-trust"));
  assert.ok(argv.indexOf("--dangerously-bypass-hook-trust") < argv.length - 1, "options come before the prompt");
  assert.match(prompt, /^Write a failing test for the issue\./);
  assert.match(prompt, /hk_open/);
  assert.match(prompt, /"harness":"coding"/);
  assert.match(prompt, /"stopAfter":"specify"/);
  assert.ok(existsSync(join(ws, ".agents/skills/harnesskit-coding-specify/SKILL.md")), "compiled skills are installed");
  assert.match(readFileSync(join(ws, "AGENTS.md"), "utf8"), /HarnessKit/);
  assert.ok(existsSync(join(ws, ".codex/hooks.json")), "the pre-tool hook is configured");
  assert.deepEqual(out.gate_events, [
    { phase: "specify", gate: "spec", blocked: true },
    { phase: "specify", gate: "spec", blocked: false },
  ]);
});

test("codex bare: no harness files, no MCP, the task prompt unchanged", async () => {
  const ws = repo();
  const agent = new CliAgent({ id: "codex-cli", cli: "codex", bin: fakeCodex() });
  await agent.run({ task: { id: "t1", prompt: "P", meta: {} }, workspace: ws, condition: "bare", model: "openai:gpt-x", seed: 1, runDir: tmp("hk-run-"), timeoutMs: 30_000, harness });
  const argv = readFileSync(join(ws, ".argv"), "utf8").split("\0").slice(0, -1);
  assert.equal(argv.at(-1), "P");
  assert.ok(!argv.some((a) => a.includes("mcp_servers")));
  assert.ok(!existsSync(join(ws, "AGENTS.md")) && !existsSync(join(ws, ".agents")));
});

test("SWT collect: harness files never enter the graded patch", async () => {
  const ws = repo();
  const base = execSync("git rev-parse HEAD", { cwd: ws, encoding: "utf8" }).trim();
  mkdirSync(join(ws, "tests"));
  writeFileSync(join(ws, "tests/test_issue.py"), "def test_x():\n    assert False\n");
  for (const p of ["AGENTS.md", ".agents/skills/harnesskit-x/SKILL.md", ".codex/hooks.json", ".harness/runs/r/journal.jsonl", ".mcp.json"]) {
    mkdirSync(join(ws, p, ".."), { recursive: true });
    writeFileSync(join(ws, p), "x\n");
  }
  const bench = new SwtBenchLite({ home: "/nonexistent" });
  const pred = await bench.collect({ id: "i1", prompt: "", meta: { base_commit: base } }, ws);
  const payload = pred!.payload as { model_patch: string; full_patch: string; dropped_non_test_files: string[] };
  assert.match(payload.model_patch, /tests\/test_issue\.py/);
  assert.doesNotMatch(payload.full_patch, /AGENTS\.md|\.agents\/|\.codex\/|\.harness\/|\.mcp\.json/);
  assert.deepEqual(payload.dropped_non_test_files, []);
});

/** A fake `claude` recording its argv (NUL-separated) and printing a stream-json result line. */
function fakeClaude(): string {
  const dir = tmp("hk-fake-claude-");
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.0.0 (Claude Code)"; exit 0; fi
printf '%s\\0' "$@" > "$PWD/.argv"
echo '{"type":"result","subtype":"success","result":"done","total_cost_usd":0.01,"usage":{"input_tokens":3,"output_tokens":2}}'
`);
  chmodSync(bin, 0o755);
  return bin;
}

test("claude harnessed: the HarnessKit MCP server replaces the empty strict MCP config; project settings carry the hook; skills in .claude/skills", async () => {
  const ws = repo();
  const agent = new CliAgent({ id: "claude-code", cli: "claude", bin: fakeClaude() });
  await agent.check("harnessed", "anthropic:claude-x");
  const out = await agent.run({ task: { id: "t1", prompt: "Fix the bug.", meta: {} }, workspace: ws, condition: "harnessed", model: "anthropic:claude-x", seed: 1, runDir: tmp("hk-run-"), timeoutMs: 30_000, harness: { name: "coding", input: {} } });
  const argv = readFileSync(join(ws, ".argv"), "utf8").split("\0").slice(0, -1);
  const i = argv.indexOf("--mcp-config");
  const cfg = JSON.parse(argv[i + 1]!) as { mcpServers: Record<string, { command: string; args: string[] }> };
  assert.deepEqual(Object.keys(cfg.mcpServers), ["harnesskit"]);
  assert.ok(cfg.mcpServers["harnesskit"]!.args.includes("serve") && cfg.mcpServers["harnesskit"]!.args.includes(ws));
  assert.equal(argv.filter((a) => a === "--mcp-config").length, 1, "one strict MCP config, never the empty one too");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.match(argv[argv.indexOf("-p") + 1]!, /^Fix the bug\.[\s\S]*hk_open/);
  assert.ok(existsSync(join(ws, ".claude/settings.json")) && existsSync(join(ws, ".claude/skills")));
  assert.equal(out.final_text, "done");
});

test("harnessed prompt: only the coding harness gets the task text as input; triage and research get exactly their own input", () => {
  const openArg = (p: string) => JSON.parse(/call hk_open with (\{.*\}) \(|call hk_open with (\{.*\}),? then/.exec(p)!.slice(1).find(Boolean)!);
  assert.deepEqual(openArg(harnessPrompt("Fix it.", { name: "coding", input: {} })).input, { task: "<the task above, verbatim>" });
  assert.deepEqual(openArg(harnessPrompt("Triage #101.", { name: "triage", input: { issue: "101" } })), { harness: "triage", input: { issue: "101" } });
  assert.deepEqual(openArg(harnessPrompt("Q?", { name: "research", input: { question: "Q?", today: "2026-12-07" } })).input, { question: "Q?", today: "2026-12-07" });
  assert.doesNotMatch(harnessPrompt("Triage #101.", { name: "triage", input: { issue: "101" } }), /full task text/);
});
