import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CliAgent, claudeMixArgs, claudeUsage } from "../src/evals/lift/agents/cli.ts";
import { loadExperiment, validateExperiment } from "../src/evals/lift/preregistration.ts";
import { runExperiment } from "../src/evals/lift/runner.ts";
import { NotBuiltError, type AgentRunner, type ArmRef, type Benchmark, type BenchTask, type ConditionId, type Experiment, type ModelMix } from "../src/evals/lift/types.ts";
import { EVALS_DIR } from "../src/evals/paths.ts";

const PILOT = join(EVALS_DIR, "experiments", "lift-swtbench-lite-pilot.json");
const OPUS = "anthropic:claude-opus-5-5";
const SONNET = "anthropic:claude-sonnet-5-5";

const MIX: ModelMix = {
  effort: "medium",
  workers: { reader: { model: "anthropic:claude-haiku-5-5", description: "Reads and searches files", prompt: "Read what you are asked to and report the relevant lines.", tools: ["Read", "Grep"] } },
  advisor: OPUS,
  policy: "Delegate reading to the reader subagent.",
};

test("claudeMixArgs: effort, workers as --agents JSON, advisor as a setting, policy appended", () => {
  const a = claudeMixArgs(MIX);
  assert.deepEqual(a.slice(0, 2), ["--effort", "medium"]);
  const agents = JSON.parse(a[a.indexOf("--agents") + 1]!) as Record<string, Record<string, unknown>>;
  assert.deepEqual(agents["reader"], { description: "Reads and searches files", prompt: "Read what you are asked to and report the relevant lines.", model: "claude-haiku-5-5", tools: ["Read", "Grep"] });
  assert.deepEqual(JSON.parse(a[a.indexOf("--settings") + 1]!), { advisorModel: "claude-opus-5-5" });
  assert.equal(a[a.indexOf("--append-system-prompt") + 1], "Delegate reading to the reader subagent.");
  assert.deepEqual(claudeMixArgs({ effort: "low" }), ["--effort", "low"]);
});

test("claudeUsage: per-model tokens and cost from modelUsage; totals summed, input counts cache reads and writes", () => {
  const u = claudeUsage({
    total_cost_usd: 0.0437,
    usage: { input_tokens: 4, output_tokens: 141 },
    modelUsage: {
      "claude-haiku-5-5": { inputTokens: 1207, outputTokens: 23, cacheReadInputTokens: 0, cacheCreationInputTokens: 24478, costUSD: 0.0032 },
      "claude-sonnet-5-5": { inputTokens: 4, outputTokens: 141, cacheReadInputTokens: 52779, cacheCreationInputTokens: 8452, costUSD: 0.0405 },
    },
  });
  assert.equal(u.cost_usd, 0.0437);
  assert.equal(u.input_tokens, 1207 + 24478 + 4 + 52779 + 8452);
  assert.equal(u.output_tokens, 164);
  assert.equal(u.cached_input_tokens, 52779);
  assert.deepEqual(u.by_model!["claude-haiku-5-5"], { input_tokens: 1207, output_tokens: 23, cache_read_tokens: 0, cache_write_tokens: 24478, cost_usd: 0.0032 });
  assert.equal(u.subagents, undefined);
  const withStats = claudeUsage({ total_cost_usd: 0.03, modelUsage: { "claude-haiku-5-5": { inputTokens: 1, outputTokens: 1, costUSD: 0.01 } }, subagent_stats: { spawned: 2, failed: 1, completed: 1, by_type: { reader: 2 } } });
  assert.deepEqual(withStats.subagents, { spawned: 2, failed: 1, by_type: { reader: 2 } });
  // Without modelUsage: the old top-level reading.
  assert.deepEqual(claudeUsage({ total_cost_usd: 1, usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7 } }), { input_tokens: 5, output_tokens: 6, cached_input_tokens: 7, cost_usd: 1 });
});

/** A stand-in `claude` that echoes its arguments as the result and reports two models. */
function fakeClaude(dir: string): string {
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("9.9.9 (fake)"); process.exit(0); }
console.log(JSON.stringify({ type: "result", result: JSON.stringify(process.argv.slice(2)), total_cost_usd: 0.5,
  modelUsage: { "claude-sonnet-5-5": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.3 },
                "claude-opus-5-5": { inputTokens: 20, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.2 } } }));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test("CliAgent (claude) with a mix: the mix goes in before the prompt, and usage comes back per model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-mix-"));
  const ws = join(dir, "ws");
  mkdirSync(ws);
  const agent = new CliAgent({ id: "cc", cli: "claude", bin: fakeClaude(dir), mix: MIX, extraArgs: ["--disallowedTools", "WebSearch"] });
  await agent.check("bare", SONNET);
  const run = await agent.run({ task: { id: "t", prompt: "do the task", meta: {} }, workspace: ws, condition: "bare", model: SONNET, seed: 1, runDir: join(dir, "run"), timeoutMs: 30_000 });
  const argv = JSON.parse(run.final_text) as string[];
  const p = argv.indexOf("do the task");
  assert.ok(p > argv.indexOf("--agents") && p > argv.indexOf("--settings") && p > argv.indexOf("--effort"), "mix before the prompt");
  assert.equal(argv[argv.indexOf("--model") + 1], "claude-sonnet-5-5", "the trial's model stays the main model");
  assert.deepEqual(argv.slice(-2), ["--disallowedTools", "WebSearch"], "extra args keep their place at the end");
  assert.equal(run.usage.cost_usd, 0.5);
  assert.deepEqual(Object.keys(run.usage.by_model!).sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
  const cmd = JSON.parse(readFileSync(join(dir, "run", "command.json"), "utf8")) as { args: string[] };
  assert.ok(cmd.args.includes("<task prompt>") && cmd.args.includes("--agents"));
  rmSync(dir, { recursive: true, force: true });
});

test("a mix on a CLI that cannot mix models fails before any trial", async () => {
  const agent = new CliAgent({ id: "cx", cli: "codex", bin: process.execPath, mix: { effort: "low" } });
  await assert.rejects(agent.check("bare", "openai:gpt-5.6"), NotBuiltError);
});

test("validateExperiment: per-agent models, mixes and arm hypotheses", () => {
  const e = loadExperiment(PILOT);
  const base: Experiment = {
    ...e,
    models: [OPUS, SONNET],
    agents: [
      { id: "solo", kind: "cli", cli: "claude", conditions: ["bare", "harnessed"] },
      { id: "mixed", kind: "cli", cli: "claude", conditions: ["bare", "harnessed"], models: [SONNET], mix: MIX },
    ],
    hypotheses: [
      { id: "H-mix", statement: "Sonnet with an Opus advisor and Haiku workers matches Opus alone", arms: [{ agent: "solo", condition: "harnessed", model: OPUS }, { agent: "mixed", condition: "harnessed", model: SONNET }], metric: "resolve_rate", direction: "two-sided", test: "mcnemar-exact", alpha: 0.05, confirmatory: true },
    ],
  };
  assert.deepEqual(validateExperiment(base), []);
  const bad = (x: Partial<Experiment>) => validateExperiment({ ...base, ...x });
  assert.ok(bad({ agents: [base.agents[0]!, { ...base.agents[1]!, models: ["anthropic:claude-haiku-5-5"] }] }).some((p) => p.includes("not in the experiment's models")));
  assert.ok(bad({ agents: [base.agents[0]!, { ...base.agents[1]!, cli: "codex" }] }).some((p) => p.includes("cli claude or agy only")));
  assert.ok(bad({ agents: [base.agents[0]!, { ...base.agents[1]!, mix: { workers: { Reader: { model: "haiku", description: "", prompt: "x" } } } }] }).some((p) => p.includes("kebab-case")));
  assert.ok(bad({ agents: [base.agents[0]!, { ...base.agents[1]!, mix: { effort: "huge" as never } }] }).some((p) => p.includes("mix.effort")));
  const arms = base.hypotheses[0]!.arms!;
  assert.ok(bad({ hypotheses: [{ ...base.hypotheses[0]!, arms: [arms[0], { ...arms[1], model: OPUS }] }] }).some((p) => p.includes("does not run model")));
  assert.ok(bad({ hypotheses: [{ ...base.hypotheses[0]!, arms: [arms[0], arms[0]] }] }).some((p) => p.includes("the same")));
  assert.ok(bad({ hypotheses: [{ ...base.hypotheses[0]!, agent: "solo" }] }).some((p) => p.includes("not both")));
  assert.ok(bad({ agents: [base.agents[0]!, { ...base.agents[1]!, id: "solo" }] }).some((p) => p.includes("unique")));
});

/* --------------------- running and analysing arms ---------------------- */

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
  };
}

/** solo@Opus solves every task at $1; solo@Sonnet the even ones at $0.4; mixed@Sonnet all but t1 at $0.5 (Sonnet $0.3 + Opus $0.2). */
function armAgent(id: string): AgentRunner {
  return {
    id,
    kind: "cli",
    async check() {},
    async version() {
      return `${id}@1`;
    },
    async run({ task, model }) {
      const i = Number(task.id.slice(1));
      const good = id === "solo" ? model === OPUS || i % 2 === 0 : i !== 1;
      const by_model =
        id === "mixed"
          ? { "claude-sonnet-5-5": { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.3 }, "claude-opus-5-5": { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.2 } }
          : undefined;
      const cost = id === "mixed" ? 0.5 : model === OPUS ? 1 : 0.4;
      return { usage: { input_tokens: 10, output_tokens: 1, cached_input_tokens: 0, cost_usd: cost, ...(by_model ? { by_model } : {}) }, wall_ms: 1000, exit: "ok", final_text: good ? "good" : "bad", trajectory: [], gate_events: [], agent_version: `${id}@1` };
    },
  };
}

test("runExperiment with per-agent models and an arm hypothesis: only registered cells run, arms are paired by task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-mix-"));
  const e = loadExperiment(PILOT);
  const n = 8;
  const x: Experiment = {
    ...e,
    id: "lift-test-mix",
    benchmark: { id: "fake", version: "fake@1", split: "test", task_selection: { method: "sha256-salted", salt: "s", n } },
    models: [OPUS, SONNET],
    agents: [
      { id: "solo", kind: "cli", cli: "claude", conditions: ["bare"] },
      { id: "mixed", kind: "cli", cli: "claude", conditions: ["bare"], models: [SONNET], mix: { effort: "low" } },
    ],
    hypotheses: [
      { id: "H-mix-vs-opus", statement: "mixed Sonnet vs Opus alone", arms: [{ agent: "solo", condition: "bare", model: OPUS }, { agent: "mixed", condition: "bare", model: SONNET }], metric: "resolve_rate", direction: "two-sided", test: "mcnemar-exact", alpha: 0.05, confirmatory: true },
      { id: "H-mix-vs-sonnet", statement: "mixed Sonnet beats Sonnet alone", arms: [{ agent: "solo", condition: "bare", model: SONNET }, { agent: "mixed", condition: "bare", model: SONNET }], metric: "resolve_rate", direction: "greater", test: "mcnemar-exact", alpha: 0.05, confirmatory: false },
    ],
    sample_size: { tasks: n, trials: 1, justification: "unit test" },
  };
  assert.deepEqual(validateExperiment(x), []);
  const file = join(dir, "exp.json");
  writeFileSync(file, JSON.stringify(x, null, 2));
  const res = await runExperiment({ file, resultsRoot: join(dir, "results"), benchmark: fakeBench(n), agentFactory: (s) => armAgent(s.id) });
  assert.equal(res.analysis.expected_trials, n * 3, "solo on two models, mixed on one");
  assert.equal(res.analysis.recorded_trials, n * 3);
  assert.equal(res.status, "complete");
  assert.deepEqual(Object.keys(res.analysis.conditions).sort(), [`mixed@${SONNET}`, `solo@${OPUS}`, `solo@${SONNET}`]);

  const mixedBare = res.analysis.conditions[`mixed@${SONNET}`]!["bare"]!;
  assert.deepEqual(mixedBare.cost_by_model, { "claude-sonnet-5-5": 0.3, "claude-opus-5-5": 0.2 });
  assert.equal(mixedBare.delegation, null, "no subagent stats reported: null, not zero");

  const vsOpus = res.analysis.arm_comparisons.find((c) => c.hypothesis === "H-mix-vs-opus")!;
  assert.equal(vsOpus.tasks_paired, n);
  assert.deepEqual(vsOpus.table, { both: n - 1, only_a: 1, only_b: 0, neither: 0 });
  assert.equal(vsOpus.cost_usd_delta.mean_a, 1);
  assert.equal(vsOpus.cost_usd_delta.mean_b, 0.5);
  assert.equal(vsOpus.overhead.cost_ratio, 0.5);
  assert.deepEqual(vsOpus.by_model.b, { "claude-sonnet-5-5": 0.3, "claude-opus-5-5": 0.2 });
  assert.deepEqual(vsOpus.by_model.a, {}, "trials without per-model usage are not guessed");

  const vsSonnet = res.analysis.arm_comparisons.find((c) => c.hypothesis === "H-mix-vs-sonnet")!;
  assert.deepEqual(vsSonnet.table, { both: n / 2, only_a: 0, only_b: n / 2 - 1, neither: 1 });
  const h = res.analysis.hypotheses.find((y) => y.id === "H-mix-vs-sonnet")!;
  assert.equal(h.estimate, (n / 2 - 1) / n);
  assert.equal(h.p_value, 0.125); // one-sided McNemar, 3 discordant pairs all one way
  assert.equal(res.analysis.hypotheses.find((y) => y.id === "H-mix-vs-opus")!.verdict, "not supported");
  rmSync(dir, { recursive: true, force: true });
});

test("harnessHint: an agent's own harness wins over the benchmark's default", async () => {
  const { harnessHint } = await import("../src/evals/lift/runner.ts");
  const bench = { harnessFor: () => ({ name: "multi", input: { goal: "g" } }) };
  const task = { id: "t", prompt: "p", meta: {} };
  assert.deepEqual(harnessHint({ id: "a", kind: "cli", cli: "claude", conditions: ["bare"] }, bench, task), { harness: { name: "multi", input: { goal: "g" } } });
  assert.deepEqual(harnessHint({ id: "a", kind: "cli", cli: "claude", conditions: ["bare"], harness: { name: "coding", input: {} } }, bench, task), { harness: { name: "coding", input: {} } });
  assert.deepEqual(harnessHint({ id: "a", kind: "cli", cli: "claude", conditions: ["bare"] }, {}, task), {});
});

test("harnessed with mix.route: HarnessKit's worker/reviewer subagents are installed on the routed models; without it, none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-route-"));
  const bin = fakeClaude(dir);
  const run = async (id: string, mix: ModelMix) => {
    const ws = join(dir, id);
    mkdirSync(ws);
    const a = new CliAgent({ id, cli: "claude", bin, mix });
    await a.run({ task: { id: "t", prompt: "q", meta: {} }, workspace: ws, condition: "harnessed", model: SONNET, seed: 1, runDir: join(dir, `${id}-run`), timeoutMs: 30_000, harness: { name: "research", input: { question: "q" } } });
    return ws;
  };
  const routed = await run("routed", { effort: "medium", route: { worker: "anthropic:claude-haiku-5-5" } });
  assert.match(readFileSync(join(routed, ".claude/agents/harnesskit-worker.md"), "utf8"), /model: claude-haiku-5-5/);
  assert.equal(existsSync(join(routed, ".claude/agents/harnesskit-reviewer.md")), false, "only the routed roles");
  const solo = await run("solo", { effort: "medium" });
  assert.equal(existsSync(join(solo, ".claude/agents/harnesskit-worker.md")), false, "a single-model arm stays single-model");
  rmSync(dir, { recursive: true, force: true });
});

test("validateExperiment: mix.route needs Claude models, known roles and a harnessed condition", () => {
  const e = loadExperiment(PILOT);
  const agent = (mix: ModelMix, conditions: Experiment["agents"][number]["conditions"] = ["bare", "harnessed"]) => ({ ...e, models: [SONNET], agents: [{ id: "r", kind: "cli" as const, cli: "claude" as const, conditions, mix }], hypotheses: [{ id: "H", statement: "s", agent: "r", compare: ["bare", "harnessed"] as ["bare", "harnessed"], metric: "resolve_rate", direction: "greater" as const, test: "mcnemar-exact" as const, alpha: 0.05, confirmatory: true }] });
  assert.deepEqual(validateExperiment(agent({ route: { worker: "anthropic:claude-haiku-5-5", reviewer: "sonnet" } })), []);
  assert.ok(validateExperiment(agent({ route: { worker: "openai:gpt-5.6-mini" } })).some((p) => p.includes("Claude model")));
  assert.ok(validateExperiment(agent({ route: { planner: "haiku" } as never })).some((p) => p.includes("unknown role")));
});

test("validateExperiment: an agent may skip bare when only arms hypotheses use it and another agent runs bare", () => {
  const e = loadExperiment(PILOT);
  const arms: [ArmRef, ArmRef] = [{ agent: "solo", condition: "harnessed", model: SONNET }, { agent: "routed", condition: "harnessed", model: SONNET }];
  const x: Experiment = {
    ...e,
    models: [SONNET],
    agents: [
      { id: "solo", kind: "cli", cli: "claude", conditions: ["bare", "harnessed"] },
      { id: "routed", kind: "cli", cli: "claude", conditions: ["harnessed"], mix: { route: { worker: "haiku" } } },
    ],
    hypotheses: [{ id: "H", statement: "s", arms, metric: "resolve_rate", direction: "two-sided", test: "mcnemar-exact", alpha: 0.05, confirmatory: true }],
  };
  assert.deepEqual(validateExperiment(x), []);
  const lift = { id: "L", statement: "s", agent: "routed", compare: ["bare", "harnessed"] as [ConditionId, ConditionId], metric: "resolve_rate", direction: "greater" as const, test: "mcnemar-exact" as const, alpha: 0.05, confirmatory: false };
  assert.ok(validateExperiment({ ...x, hypotheses: [...x.hypotheses, lift] }).some((p) => p.includes("must compare arms")));
  assert.ok(validateExperiment({ ...x, agents: [{ ...x.agents[0]!, conditions: ["harnessed"] }, x.agents[1]!] }).some((p) => p.includes("at least one agent needs a bare")));
});

test("agyParse: session tokens from the result, subagent tokens from their transcripts, grouped by model; no cost", async () => {
  const { agyParse } = await import("../src/evals/lift/agents/cli.ts");
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "c", init: { model: "gemini-4-neon-medium", cwd: "/w" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "subagent", state: "ACTIVE", subagent_info: { subagents: [{ type_name: "harnesskit-worker" }] } } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "subagent", state: "DONE", subagent_info: { subagents: [{ type_name: "harnesskit-worker", conversation_id: "s1", log_uri: "file:///logs/s1.jsonl" }] } } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Answer: x", usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 600, total_tokens: 1050 } } }),
  ].join("\n");
  const logs: Record<string, string> = {
    "/logs/s1.jsonl": [JSON.stringify({ type: "SYSTEM_MESSAGE" }), JSON.stringify({ model: "gemini-4-hydrogen-tiered-high", input_tokens: 300, cache_read_tokens: 200, output_tokens: 40 }), JSON.stringify({ model: "gemini-4-hydrogen-tiered-high", input_tokens: 10, cache_read_tokens: 0, output_tokens: 5 })].join("\n"),
  };
  const r = agyParse(stdout, (p) => logs[p] ?? null);
  assert.equal(r.final_text, "Answer: x");
  assert.deepEqual(r.usage.by_model!["gemini-4-neon-medium"], { input_tokens: 400, output_tokens: 70, cache_read_tokens: 600, cache_write_tokens: 0, cost_usd: null });
  assert.deepEqual(r.usage.by_model!["gemini-4-hydrogen-tiered-high"], { input_tokens: 310, output_tokens: 45, cache_read_tokens: 200, cache_write_tokens: 0, cost_usd: null });
  assert.equal(r.usage.input_tokens, 1000 + 510);
  assert.equal(r.usage.output_tokens, 115);
  assert.equal(r.usage.cost_usd, null);
  assert.deepEqual(r.usage.subagents, { spawned: 1, failed: 0, by_type: { "harnesskit-worker": 1 } });
  const failed = agyParse(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "quota" } }));
  assert.match(failed.final_text, /agy status ERROR: quota/);
  assert.equal(failed.error, "agy status ERROR: quota", "a failed status is an error, so a quota refusal is not recorded as a result");
});
