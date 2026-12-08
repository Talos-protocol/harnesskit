import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, say } from "../src/evals/adapters.ts";
import { researchOracleAdapter, triageOracleAdapter, type ResearchOracle, type TriageOracle } from "../src/evals/drivers.ts";
import { ResearchBenchmark, TriageBenchmark } from "../src/evals/external/process-bench.ts";
import { EmbeddedAgent } from "../src/evals/lift/agents/embedded.ts";
import type { ModelAdapter } from "../src/core/types.ts";

/*
 * The embedded agent (HarnessKit makes the model calls) on the triage and
 * research benchmarks: harnessed runs the recipe in the prepared workspace
 * against its recorded data; bare runs a plain tool loop with the same code
 * and shell tools and the task's written output contract. Models are scripted
 * here (the suites' oracles); live runs use any adapter, e.g. the Kaggle
 * model proxy.
 */

const SUITES = join(import.meta.dirname, "../../evals/suites");
const hidden = <T>(suite: string, task: string, f: string) => JSON.parse(readFileSync(join(SUITES, suite, "tasks", task, "hidden", f), "utf8")) as T;
const tmp = (p: string) => mkdtempSync(join(tmpdir(), `hk-emb-${p}-`));
const out = () => ({ runId: "t", outDir: tmp("out") });

const runWith = (adapter: ModelAdapter, recipe: string) => new EmbeddedAgent({ id: "a", recipe, adapterFor: async () => adapter });

test("embedded agent: coding, triage, research and multi are supported recipes", async () => {
  const fake = { provider: "scripted", step: async () => say("x") } as ModelAdapter;
  for (const r of ["coding", "triage", "research", "multi"]) await runWith(fake, r).check("harnessed", "scripted:oracle");
  await assert.rejects(runWith(fake, "nope").check("harnessed", "scripted:oracle"), /no lift driver/);
});

test("embedded harnessed triage: the recipe runs on the workspace's tracker; its recorded decision grades as resolved", async () => {
  const bench = new TriageBenchmark();
  const task = (await bench.tasks()).find((t) => t.id === "duplicate-empty-report")!;
  const ws = await bench.prepare(task, tmp("tr"));
  const adapter = triageOracleAdapter(hidden<TriageOracle>("triage-labelled", task.id, "oracle.json"), hidden("triage-labelled", task.id, "labels.json"));
  const r = await runWith(adapter, "triage").run({ task, workspace: ws, condition: "harnessed", model: "scripted:oracle", seed: 1, runDir: tmp("run"), timeoutMs: 60_000, harness: bench.harnessFor(task) });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.exit, "success");
  assert.ok(r.gate_events.length > 0, "gate verdicts come from the run's journal");
  const pred = await bench.collect(task, ws, r.final_text);
  assert.equal((pred!.payload as { source: string }).source, "harness");
  const [g] = await bench.grade([pred!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
});

test("embedded harnessed research: the recipe reads only the workspace corpus; its report and claims grade as resolved", async () => {
  const bench = new ResearchBenchmark();
  const task = (await bench.tasks()).find((t) => t.id === "team-sla")!;
  const ws = await bench.prepare(task, tmp("rs"));
  const adapter = researchOracleAdapter(hidden<ResearchOracle>("research-qa", task.id, "oracle.json"));
  const r = await runWith(adapter, "research").run({ task, workspace: ws, condition: "harnessed", model: "scripted:oracle", seed: 1, runDir: tmp("run"), timeoutMs: 60_000, harness: bench.harnessFor(task) });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.exit, "success");
  const pred = await bench.collect(task, ws, r.final_text);
  assert.equal((pred!.payload as { source: string }).source, "harness");
  const [g] = await bench.grade([pred!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
});

test("embedded bare triage: a plain tool loop with the same code tools; the file it writes is graded", async () => {
  const bench = new TriageBenchmark();
  const task = (await bench.tasks()).find((t) => t.id === "duplicate-empty-report")!;
  const ws = await bench.prepare(task, tmp("tr"));
  const seen: string[][] = [];
  const steps = [call("code_view", { path: ".harnesskit/issues/issues.json" }), call("code_create", { path: "triage.json", content: JSON.stringify({ category: "bug", state: "wontfix", severity: "s3", component: "export", owner: null, duplicate_of: "101" }) }), say("Done.")];
  const adapter: ModelAdapter = {
    provider: "scripted",
    async step(req) {
      seen.push(req.tools.map((t) => t.name));
      return structuredClone(steps[req.messages.filter((m) => m.role === "assistant").length]!);
    },
  };
  const r = await runWith(adapter, "triage").run({ task, workspace: ws, condition: "bare", model: "scripted:oracle", seed: 1, runDir: tmp("run"), timeoutMs: 60_000, harness: bench.harnessFor(task) });
  assert.equal(r.error, undefined, r.error);
  assert.ok(seen[0]!.includes("code_view") && seen[0]!.includes("shell_run"), seen[0]!.join(","));
  assert.equal(new Set(seen[0]!).size, seen[0]!.length, `each tool is declared once (providers reject duplicates): ${seen[0]!.join(",")}`);
  assert.ok(!seen[0]!.some((t) => t.startsWith("submit_")), "bare gets no harness tools");
  const pred = await bench.collect(task, ws, r.final_text);
  assert.equal((pred!.payload as { source: string }).source, "file");
  const [g] = await bench.grade([pred!], out());
  assert.equal(g!.pass, true, JSON.stringify(g!.details));
});

test("embedded harnessed multi: the recipe decomposes, runs task agents in worktrees and merges to hk/<run>/integration", async () => {
  const { execSync } = await import("node:child_process");
  const { cpSync } = await import("node:fs");
  const { loadSuite } = await import("../src/evals/suites.ts");
  const { multiDriver } = await import("../src/evals/drivers.ts");
  const t = loadSuite("orchestration-projects").tasks.find((x) => x.spec.id === "multiply-square")!;
  const ws = join(tmp("multi"), "repo");
  cpSync(t.workspace, ws, { recursive: true });
  execSync("git init -q && git add -A && git -c user.email=e@e -c user.name=e commit -qm task", { cwd: ws });
  const adapter = multiDriver.oracle!(t);
  const task = { id: t.spec.id, prompt: String(t.spec["goal"]), meta: {} };
  const r = await runWith(adapter, "multi").run({ task, workspace: ws, condition: "harnessed", model: "scripted:oracle", seed: 1, runDir: tmp("run"), timeoutMs: 120_000, harness: { name: "multi", input: { goal: task.prompt } } });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.exit, "success");
  const branches = execSync("git for-each-ref --format='%(refname:short)' 'refs/heads/hk/*/integration'", { cwd: ws, encoding: "utf8" }).trim();
  assert.match(branches, /^hk\/.+\/integration$/);
});

test("embedded agent: recipe 'coding:adaptive' runs the coding recipe with the adaptive strategy", async () => {
  const { AiderPolyglotPython } = await import("../src/evals/external/public-bench.ts");
  const bench = new AiderPolyglotPython();
  const task = (await bench.tasks()).find((t) => t.id === "bottle-song")!;
  const ws = await bench.prepare(task, tmp("poly"));
  const seen: string[] = [];
  const adapter: ModelAdapter = { provider: "scripted", async step(req) { seen.push(/^\[phase:([\w.-]+)\]/.exec(req.system)?.[1] ?? "?"); return say("stop"); } };
  const agent = runWith(adapter, "coding:adaptive");
  await agent.check("harnessed", "scripted:oracle");
  assert.match((await agent.version())!, /coding:adaptive@/);
  await agent.run({ task, workspace: ws, condition: "harnessed", model: "scripted:oracle", seed: 1, runDir: tmp("run"), timeoutMs: 60_000, harness: bench.harnessFor(task) });
  assert.equal(seen[0], "solve");
});
