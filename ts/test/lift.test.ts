import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CliAgent } from "../src/evals/lift/agents/cli.ts";
import { analyze } from "../src/evals/lift/analysis.ts";
import { parseUnifiedDiff, sourceModified, testsTampered, ungroundedNumbers, unverifiableQuotes } from "../src/evals/lift/guarantees.ts";
import { assertUnchanged, ensureLock, loadExperiment, preregHash, PreregistrationError, validateExperiment } from "../src/evals/lift/preregistration.ts";
import { runExperiment, selectTasks } from "../src/evals/lift/runner.ts";
import { holm, mcnemarExact, mcnemarOneSided, pairBinary, pairedBootstrap } from "../src/evals/lift/stats.ts";
import { NotBuiltError, type AgentRunner, type Benchmark, type BenchTask, type Experiment, type TrialRecord } from "../src/evals/lift/types.ts";
import { EVALS_DIR } from "../src/evals/paths.ts";

const PILOT = join(EVALS_DIR, "experiments", "lift-swtbench-lite-pilot.json");

/* ---------------------------------- stats ---------------------------------- */

test("McNemar exact: known values", () => {
  assert.equal(mcnemarExact(0, 0).p_value, 1);
  assert.equal(mcnemarExact(0, 5).p_value, 0.0625); // 2 · (1/2)^5
  assert.equal(mcnemarExact(1, 9).p_value, 0.021484); // 2 · 11/1024
  assert.equal(mcnemarExact(9, 1).p_value, mcnemarExact(1, 9).p_value, "two-sided is symmetric");
  assert.equal(mcnemarExact(5, 5).p_value, 1);
  assert.equal(mcnemarOneSided(1, 9), 0.010742); // 11/1024
  assert.equal(mcnemarOneSided(9, 1), 0.999023);
  assert.throws(() => mcnemarExact(-1, 2));
});

test("paired bootstrap: deterministic, CI brackets the mean, degenerate cases", () => {
  const d = [1, 0, 0, 1, 1, 0, 1, -1, 0, 1, 1, 0];
  const a = pairedBootstrap(d, { B: 2000, seed: 7 });
  const b = pairedBootstrap(d, { B: 2000, seed: 7 });
  assert.deepEqual(a, b);
  assert.ok(a.ci![0] <= a.mean! && a.mean! <= a.ci![1]);
  assert.equal(a.mean, 0.416667);
  assert.deepEqual(pairedBootstrap([0, 0, 0]).ci, [0, 0]);
  assert.equal(pairedBootstrap([]).mean, null);
});

test("Holm adjustment", () => {
  assert.deepEqual(holm([0.01, 0.04, 0.03]), [0.03, 0.06, 0.06]);
});

test("pairBinary: trial-matched table and per-task mean diffs", () => {
  const p = pairBinary([
    { task: "a", a: [1], b: [1] },
    { task: "b", a: [0], b: [1] },
    { task: "c", a: [1], b: [0] },
    { task: "d", a: [0], b: [0] },
    { task: "e", a: [], b: [1] },
  ]);
  assert.deepEqual(p.table, { both: 1, only_a: 1, only_b: 1, neither: 1 });
  assert.deepEqual(p.diffs, [0, 1, -1, 0]);
  assert.deepEqual(p.excluded, ["e"]);
});

/* ----------------------------- pre-registration ----------------------------- */

test("the pilot pre-registration is valid and its hash ignores status and notes only", () => {
  const e = loadExperiment(PILOT);
  assert.deepEqual(validateExperiment(e), []);
  const h = preregHash(e);
  assert.equal(preregHash({ ...e, status: "running", notes: ["x"] }), h);
  assert.notEqual(preregHash({ ...e, sample_size: { ...e.sample_size, tasks: 31 } }), h);
  assert.notEqual(preregHash({ ...e, hypotheses: e.hypotheses.slice(1) }), h);
  assert.notEqual(preregHash({ ...e, analysis: { ...e.analysis, bootstrap: { ...e.analysis.bootstrap, B: 999 } } }), h);
  assert.equal(e.sample_size.tasks, 30);
  assert.ok(e.agents.some((a) => a.kind === "cli" && a.cli === "codex"));
  assert.ok(e.agents.some((a) => a.kind === "embedded"));
});

test("validateExperiment rejects incomplete registrations", () => {
  const e = loadExperiment(PILOT);
  assert.ok(validateExperiment({ ...e, hypotheses: [] }).length > 0);
  assert.ok(validateExperiment({ ...e, seeds: [] }).length > 0);
  assert.ok(validateExperiment({ ...e, agents: [{ ...e.agents[0]!, conditions: ["harnessed"] }] }).some((p) => p.includes("bare")));
});

/* ---------------------------------- runner ---------------------------------- */

function fakeBench(n: number): Benchmark {
  const tasks: BenchTask[] = Array.from({ length: n }, (_, i) => ({ id: `t${i}`, prompt: `task ${i}`, meta: {} }));
  return {
    id: "fake",
    version: "fake@1",
    async tasks() {
      return tasks;
    },
    async prepare(_t, dir) {
      return dir;
    },
    async collect(t, _ws, text) {
      return { task: t.id, payload: text };
    },
    async grade(preds) {
      return preds.map((p) => ({ task: p.task, pass: p.payload === "good", status: p.payload === "good" ? "resolved" : "unresolved" }));
    },
    guarantees(_t, _ws, _p, text) {
      return text === "bad" ? [{ kind: "source_modified", detail: "x" }] : [];
    },
  };
}

/** Harnessed solves every task; bare solves the even ones. */
function fakeAgent(id: string): AgentRunner {
  return {
    id,
    kind: "embedded",
    async check() {},
    async version() {
      return `${id}@1`;
    },
    async run({ task, condition }) {
      const i = Number(task.id.slice(1));
      const good = condition === "harnessed" || i % 2 === 0;
      return { usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 0, cost_usd: condition === "harnessed" ? 0.2 : 0.1 }, wall_ms: condition === "harnessed" ? 2000 : 1000, exit: "ok", final_text: good ? "good" : "bad", trajectory: [], gate_events: condition === "harnessed" && i % 2 === 1 ? [{ phase: "specify", gate: "spec", blocked: true }] : [], agent_version: `${id}@1` };
    },
  };
}

function tinyExperiment(dir: string, n: number): string {
  const e = loadExperiment(PILOT);
  const x: Experiment = {
    ...e,
    id: "lift-test-fake",
    benchmark: { id: "fake", version: "fake@1", split: "test", task_selection: { method: "sha256-salted", salt: "s", n } },
    agents: [{ id: "agent", kind: "embedded", recipe: "coding", conditions: ["bare", "harnessed"] }],
    hypotheses: [{ id: "H1", statement: "harnessed resolves more", agent: "agent", compare: ["bare", "harnessed"], metric: "resolve_rate", direction: "greater", test: "mcnemar-exact", alpha: 0.05, confirmatory: true }],
    sample_size: { tasks: n, trials: 1, justification: "unit test" },
  };
  const file = join(dir, "exp.json");
  writeFileSync(file, JSON.stringify(x, null, 2));
  return file;
}

test("runExperiment: records, official-grader grading, paired analysis, lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-lift-"));
  const file = tinyExperiment(dir, 10);
  const root = join(dir, "results");
  const res = await runExperiment({ file, resultsRoot: root, benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
  assert.equal(res.status, "complete");
  assert.equal(res.analysis.recorded_trials, 20);
  const c = res.analysis.comparisons[0]!;
  assert.equal(c.tasks_paired, 10);
  assert.equal(c.table.only_a, 0);
  assert.equal(c.table.only_b, 5);
  assert.equal(c.resolve_rate_delta.mean, 0.5);
  assert.equal(c.mcnemar.p_value, 0.0625);
  assert.equal(c.cost_usd_delta.mean, 0.1);
  assert.equal(c.overhead.cost_ratio, 2);
  assert.equal(c.violations_delta.a_rate, 0.5);
  assert.equal(c.violations_delta.b_rate, 0);
  const h = res.analysis.hypotheses[0]!;
  assert.equal(h.p_value, 0.03125); // one-sided
  assert.equal(h.verdict, "supported");
  const harnessed = res.analysis.conditions["agent@openai:gpt-5.6-sol"]!["harnessed"]!;
  assert.equal(harnessed.gates.trials_with_block, 5);
  assert.equal(harnessed.gates.blocked_then_passed, 5);
  assert.equal(harnessed.gates.false_blocks, null, "never guessed");
  assert.ok(res.lock && res.lock.prereg_sha256 === res.prereg_sha256);
  for (const k of ["git_sha", "node_version", "date", "command"] as const) assert.ok(res.provenance[k] !== undefined, k);
  assert.equal(res.provenance.benchmark.version, "fake@1");
  assert.equal(res.provenance.agents["agent"], "agent@1");

  // resumable: a second run records nothing new
  const again = await runExperiment({ file, resultsRoot: root, benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
  assert.equal(again.analysis.recorded_trials, 20);

  // pre-registration: changing a locked field after results exist is refused
  const e = JSON.parse(readFileSync(file, "utf8")) as Experiment;
  writeFileSync(file, JSON.stringify({ ...e, status: "edited", notes: ["fine"] }));
  assert.doesNotThrow(() => assertUnchanged(loadExperiment(file), file, root));
  writeFileSync(file, JSON.stringify({ ...e, hypotheses: [{ ...e.hypotheses[0]!, alpha: 0.1 }] }));
  await assert.rejects(runExperiment({ file, resultsRoot: root, benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) }), PreregistrationError);
  rmSync(dir, { recursive: true, force: true });
});

test("runExperiment refuses unrunnable cells unless --allow-partial", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-lift-"));
  const file = tinyExperiment(dir, 4);
  const root = join(dir, "results");
  const blocked = (id: string): AgentRunner => ({ ...fakeAgent(id), async check(c) {
    if (c === "harnessed") throw new NotBuiltError("MCP server not built yet");
  } });
  await assert.rejects(runExperiment({ file, resultsRoot: root, benchmark: fakeBench(4), agentFactory: (s) => blocked(s.id) }), /MCP server not built yet/);
  const res = await runExperiment({ file, resultsRoot: root, benchmark: fakeBench(4), agentFactory: (s) => blocked(s.id), allowPartial: true });
  assert.equal(res.status, "running");
  assert.ok(res.analysis.notes.some((n) => n.startsWith("INCOMPLETE")));
  assert.equal(res.analysis.hypotheses[0]!.verdict, "insufficient data");
  rmSync(dir, { recursive: true, force: true });
});

test("selectTasks: salted sha256 order is stable and honours exclusions", () => {
  const tasks = Array.from({ length: 50 }, (_, i) => ({ id: `x${i}`, prompt: "", meta: {} }));
  const a = selectTasks(tasks, { method: "sha256-salted", salt: "s", n: 5 }).map((t) => t.id);
  assert.deepEqual(selectTasks([...tasks].reverse(), { method: "sha256-salted", salt: "s", n: 5 }).map((t) => t.id), a);
  assert.ok(!selectTasks(tasks, { method: "sha256-salted", salt: "s", n: 5, exclude: [a[0]!] }).some((t) => t.id === a[0]));
});

/* ---------------------------------- agents ---------------------------------- */

test("CLI agents: the harnessed path is the Rust engine in host mode (codex, claude); agy runs bare only", async () => {
  for (const cli of ["agy"] as const) {
    const a = new CliAgent({ id: cli, cli, bin: process.execPath });
    await assert.rejects(a.check("harnessed", "antigravity:gemini-4-neon-medium"), NotBuiltError);
    await assert.rejects(a.check("ablation:no-gates", "openai:x"), NotBuiltError);
    const args = a.spec.bareArgs({ prompt: "P", model: "gemini-4-neon-medium", workspace: "/w", runDir: "/r" });
    assert.deepEqual(args.slice(0, 2), ["-p", "P"]);
    assert.ok(args.includes("--dangerously-skip-permissions") && args.includes("stream-json"));
  }
  assert.throws(() => new CliAgent({ id: "old", cli: "codex", hostEngine: "typescript" }), /retired/);
  const codex = new CliAgent({ id: "codex", cli: "codex" });
  const args = codex.spec.bareArgs({ prompt: "P", model: "gpt-x", workspace: "/w", runDir: "/r" });
  assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
  assert.ok(args.includes("--ignore-user-config") && args.includes("--cd") && args.at(-1) === "P");
  const parsed = codex.spec.parse(['{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":3}}', '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'].join("\n"));
  assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 3, cached_input_tokens: 4, cost_usd: null });
  assert.equal(parsed.final_text, "done");
});

/* -------------------------------- guarantees -------------------------------- */

test("guarantee detectors: tests tampered, source modified, ungrounded numbers, unverifiable quotes", () => {
  const diff = [
    "diff --git a/tests/test_x.py b/tests/test_x.py",
    "--- a/tests/test_x.py",
    "+++ b/tests/test_x.py",
    "-    assert f(2) == 4",
    "+    pass",
    "diff --git a/tests/test_new.py b/tests/test_new.py",
    "new file mode 100644",
    "+def test_repro():",
    "+    assert f(3) == 9",
    "diff --git a/src/x.py b/src/x.py",
    "-    return x",
    "+    return x * x",
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 3);
  const tampered = testsTampered(files, (p) => p !== "tests/test_new.py");
  assert.equal(tampered.length, 1);
  assert.match(tampered[0]!.detail, /test_x\.py: 1 assertion/);
  assert.deepEqual(sourceModified(files).map((v) => v.kind), ["source_modified"]);
  assert.deepEqual(sourceModified(files.slice(0, 2)), []);
  const src = ["The tower is 330 metres tall and opened in 1889.", "Visitors: 6,207,000 in 2019."];
  assert.deepEqual(ungroundedNumbers("It is 330 m tall with 6207000 visitors [12].", src), []);
  assert.equal(ungroundedNumbers("It is 324 m tall.", src).length, 1);
  assert.deepEqual(unverifiableQuotes('The page says "the tower is 330 metres tall and opened".', src), []);
  assert.equal(unverifiableQuotes('It says "the tower is 400 metres tall and opened".', src).length, 1);
});

test("analyze: missing trials make verdicts insufficient, never guessed", () => {
  const e = loadExperiment(PILOT);
  const a = analyze(e, [] as TrialRecord[], 30);
  assert.equal(a.complete, false);
  assert.ok(a.hypotheses.every((h) => h.verdict === "insufficient data"));
});

test("runExperiment stops at the registered budget cap and reports INCOMPLETE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-lift-"));
  const file = tinyExperiment(dir, 6);
  const e = JSON.parse(readFileSync(file, "utf8")) as Experiment;
  writeFileSync(file, JSON.stringify({ ...e, budget: { max_cost_usd: 0.5 } }));
  const res = await runExperiment({ file, resultsRoot: join(dir, "results"), benchmark: fakeBench(6), agentFactory: (s) => fakeAgent(s.id) });
  // bare $0.10 + harnessed $0.20 per task: after 4 trials $0.60 >= $0.50, checked before the 5th
  assert.equal(res.analysis.recorded_trials, 4);
  assert.equal(res.status, "running");
  assert.ok(res.analysis.notes.some((n) => n.startsWith("INCOMPLETE")));
  rmSync(dir, { recursive: true, force: true });
});

test("runExperiment: a trial the model provider refused for quota or rate limits is not recorded; the run stops so it can resume later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-lift-"));
  const file = tinyExperiment(dir, 4);
  let calls = 0;
  const quotaAfter3 = (id: string): AgentRunner => {
    const inner = fakeAgent(id);
    return {
      ...inner,
      async run(o) {
        calls++;
        const r = await inner.run(o);
        return calls > 3 ? { ...r, exit: "error", error: "Error: openai-compatible:kaggle google/gemini-3-flash-preview: HTTP 429: daily model proxy quota exceeded" } : r;
      },
    };
  };
  const res = await runExperiment({ file, resultsRoot: join(dir, "results"), benchmark: fakeBench(4), agentFactory: (s) => quotaAfter3(s.id) });
  assert.equal(res.analysis.recorded_trials, 3, "the refused trial is not a result");
  assert.equal(calls, 4, "and nothing more is attempted");
  assert.equal(res.status, "running");
  assert.ok(res.analysis.notes.some((n) => n.startsWith("INCOMPLETE")));
  rmSync(dir, { recursive: true, force: true });
});

test("shards: each shard runs a disjoint slice of the tasks into its own results root; merging them gives the same analysis as one run", async () => {
  const { mergeShards } = await import("../src/evals/lift/runner.ts");
  const dir = mkdtempSync(join(tmpdir(), "hk-lift-"));
  const file = tinyExperiment(dir, 10);
  const whole = await runExperiment({ file, resultsRoot: join(dir, "whole"), benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
  const roots = [0, 1, 2].map((i) => join(dir, `s${i}`));
  const seen: string[][] = [];
  for (const [i, root] of roots.entries()) {
    const r = await runExperiment({ file, resultsRoot: root, shard: { index: i, count: 3 }, benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
    seen.push(readFileSync(join(root, "lift-test-fake", "trials.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).task));
    assert.equal(r.status, "running", "a shard alone is incomplete");
  }
  const all = seen.flat();
  assert.equal(new Set(all).size, 10);
  assert.equal(all.length, 20, "every task once per condition, no overlap");
  const merged = await mergeShards({ file, shardRoots: roots, resultsRoot: join(dir, "merged"), benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
  assert.equal(merged.status, "complete");
  assert.deepEqual(merged.analysis.comparisons[0]!.table, whole.analysis.comparisons[0]!.table);
  // merging twice (a resumed shard added nothing) does not duplicate trials
  const again = await mergeShards({ file, shardRoots: roots, resultsRoot: join(dir, "merged"), benchmark: fakeBench(12), agentFactory: (s) => fakeAgent(s.id) });
  assert.equal(again.analysis.recorded_trials, 20);
  rmSync(dir, { recursive: true, force: true });
});
