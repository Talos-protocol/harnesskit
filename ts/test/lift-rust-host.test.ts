import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repoRustDir } from "../src/engine/binary.ts";
import { MusiqueAns } from "../src/evals/external/public-bench.ts";
import { CliAgent } from "../src/evals/lift/agents/cli.ts";
import { validateExperiment } from "../src/evals/lift/preregistration.ts";
import type { Experiment } from "../src/evals/lift/types.ts";

/*
 * Codex and Claude Code on the Rust harness engine (host_engine: "rust"). A fake CLI stands in
 * for each agent: it starts the MCP server exactly as the real CLI would from the arguments the
 * runner passes (`-c mcp_servers.harnesskit.*` for Codex, `--mcp-config` for Claude Code), then
 * plays the agent: hk_start, a wrong answer, the right one. The benchmark's own collector and
 * grader read what the engine landed. Offline; needs cargo or HK_HARNESS_BIN.
 */

const rust = repoRustDir();
const canRun = !!process.env["HK_HARNESS_BIN"] || (!!rust && spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0);
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A fake agent CLI (Node) that drives the HarnessKit MCP server it is configured with. */
function fakeAgent(cli: "codex" | "claude"): string {
  const bin = join(tmp(`hk-fake-${cli}-`), cli);
  writeFileSync(
    bin,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("${cli} 0.0.0-fake"); process.exit(0); }
fs.writeFileSync(".argv.json", JSON.stringify(argv));
let server;
if (${JSON.stringify(cli)} === "codex") {
  const get = (k) => JSON.parse(argv.find((a) => a.startsWith("mcp_servers.harnesskit." + k + "=")).split("=").slice(1).join("="));
  server = { command: get("command"), args: get("args") };
} else {
  server = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.harnesskit;
}
const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "inherit"] });
let buf = "", id = 0; const waiting = new Map();
child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise((res) => { id++; waiting.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
const call = async (name, args) => { const r = await rpc("tools/call", { name, arguments: args }); return { text: r.result.content.map((c) => c.text).join(""), error: r.result.isError }; };
(async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: ${JSON.stringify(cli)}, version: "fake" } });
  const tools = (await rpc("tools/list", {})).result.tools.map((t) => t.name);
  const brief = await call("hk_start", {});
  const wrong = await call("answer", { steps: [], answer: "unknown" });
  const right = await call("answer", { steps: [], answer: process.env.HK_FAKE_ANSWER + " [P1]" });
  fs.writeFileSync(".fake-agent.json", JSON.stringify({ instructions: init.result.instructions, tools, brief: brief.text, wrong, right }));
  child.stdin.end();
  await new Promise((r) => child.on("exit", r));
  const final = "Done: " + process.env.HK_FAKE_ANSWER;
  if (${JSON.stringify(cli)} === "codex") console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } }));
  else console.log(JSON.stringify({ type: "result", result: final, total_cost_usd: 0.01, usage: { input_tokens: 100, output_tokens: 20 } }));
})();
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("rust host engine: an experiment can choose it for codex and claude, not for agy or other agent kinds", () => {
  const base = { schema: "harnesskit-evals/experiment/0.1", id: "x", registered_at: "2026-12-10", benchmark: { id: "musique-ans", version: "v", split: "dev", task_selection: { method: "all" } }, models: ["m"], hypotheses: [] } as unknown as Experiment;
  const ok = { ...base, agents: [{ id: "cx", kind: "cli", cli: "codex", conditions: ["bare", "harnessed"], host_engine: "rust" }] } as unknown as Experiment;
  assert.deepEqual(validateExperiment(ok).filter((p) => /host_engine|Rust host/.test(p)), []);
  const agy = { ...base, agents: [{ id: "a", kind: "cli", cli: "agy", conditions: ["harnessed"], host_engine: "rust" }] } as unknown as Experiment;
  assert.ok(validateExperiment(agy).some((p) => /not agy/.test(p)));
  const emb = { ...base, agents: [{ id: "e", kind: "embedded", recipe: "coding", conditions: ["bare"], host_engine: "rust" }] } as unknown as Experiment;
  assert.ok(validateExperiment(emb).some((p) => /applies to kind cli/.test(p)));
});

for (const cli of ["codex", "claude"] as const) {
  test(`rust host engine: ${cli} answers a MuSiQue question through hk-harness mcp, graded by the benchmark`, { skip: !canRun && "needs cargo or HK_HARNESS_BIN" }, async () => {
    const bench = new MusiqueAns(30);
    const task = (await bench.tasks())[1]!;
    const ws = await bench.prepare(task, tmp("hk-mq-"));
    const gold = ((await bench.oracle!([task]))[0]!.payload as { answer: string }).answer;
    process.env["HK_FAKE_ANSWER"] = gold.toLowerCase();
    const agent = new CliAgent({ id: `${cli}-rust`, cli, bin: fakeAgent(cli), hostEngine: "rust" });
    await agent.check("harnessed", "anthropic:claude-sonnet-5-5");
    const runDir = tmp("hk-run-");
    const run = await agent.run({ task, workspace: ws, condition: "harnessed", model: "anthropic:claude-sonnet-5-5", seed: 1, runDir, timeoutMs: 120_000, harness: bench.harnessFor(task) });
    delete process.env["HK_FAKE_ANSWER"];
    assert.equal(run.error, undefined, run.error);

    const seen = JSON.parse(readFileSync(join(ws, ".fake-agent.json"), "utf8")) as { instructions: string; tools: string[]; brief: string; wrong: { text: string; error: boolean }; right: { text: string; error: boolean } };
    // The agent was given the Rust engine, not the TypeScript server: no hk_open, no skills installed.
    const argv = JSON.parse(readFileSync(join(ws, ".argv.json"), "utf8")) as string[];
    assert.ok(argv.some((a) => /^[\s\S]*call hk_start first/.test(a)), "the prompt names hk_start");
    assert.ok(!existsSync(join(ws, "AGENTS.md")) && !existsSync(join(ws, ".agents")), "nothing of the TypeScript harness is installed");
    assert.deepEqual(seen.tools.slice(0, 1), ["hk_start"]);
    assert.ok(seen.tools.includes("answer") && seen.tools.includes("related"));
    assert.match(seen.brief, /All \d+ passages, the ones most related to the question first/);
    assert.ok(seen.wrong.error && /not an answer/.test(seen.wrong.text));
    assert.ok(!seen.right.error && /^Accepted/.test(seen.right.text), seen.right.text);

    // Gate verdicts come from the engine's journal; the grader reads what the engine landed.
    assert.ok(run.gate_events.some((g) => g.gate === "answer.given" && g.blocked));
    assert.ok(run.gate_events.some((g) => g.gate === "answer.given" && !g.blocked));
    const prediction = await bench.collect(task, ws, run.final_text);
    assert.equal((prediction!.payload as { source: string }).source, "harness");
    const [grade] = await bench.grade([prediction!], { runId: "t", outDir: tmp("hk-out-") });
    assert.equal(grade!.pass, true, JSON.stringify(grade));
  });
}
