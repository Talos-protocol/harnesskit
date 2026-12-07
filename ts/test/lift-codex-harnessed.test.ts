import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CliAgent } from "../src/evals/lift/agents/cli.ts";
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
