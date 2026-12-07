import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AnthropicAdapter } from "../adapters/anthropic.ts";
import { CassetteAdapter, type CassetteMode } from "../adapters/cassette.ts";
import type { ModelAdapter } from "../core/types.ts";
import { NULL_MODEL, NullAdapter, ORACLE_MODEL } from "./adapters.ts";
import { DRIVERS, type HarnessOutcome } from "./drivers.ts";
import type { Grade } from "./graders.ts";
import { RUNS_DIR, repoRel } from "./paths.ts";
import { provenance, type Provenance } from "./provenance.ts";
import { mean, passAtK, passHatK, percentile, perTaskMean, round, trialSeed, wilson } from "./stats.ts";
import { loadSuite, type Split } from "./suites.ts";
import { findJournals, metricsOf, type TrajectoryMetrics } from "./trajectory.ts";

/**
 * L3 suite runner (design doc 06 §5, inline v0): for each task × trial,
 * prepare a fresh workspace, run the harness with the chosen model (or a
 * sanity stand-in), grade with the suite's grader, read trajectory metrics
 * from the journals, and aggregate with CIs.
 */

export type Mode = "sanity:oracle" | "sanity:null" | "model";

export type RunOptions = {
  suite: string;
  model?: string;
  sanity?: "oracle" | "null";
  trials?: number;
  split?: Split | "all";
  out?: string;
  tasks?: string[];
  cassette?: string;
  cassetteMode?: CassetteMode;
  maxCostUsd?: number;
  command?: string;
  onProgress?: (msg: string) => void;
};

export type TrialResult = {
  trial: number;
  seed: number;
  run_id: string;
  outcome: string;
  reason?: string;
  pass: boolean;
  score: number;
  grade: Record<string, unknown>;
  steps: number;
  tool_calls: number;
  tool_errors: number;
  denied: number;
  gate_failures: number;
  usage: TrajectoryMetrics["usage"] | null;
  cost_usd: number | null;
  duration_ms: number;
  run_dir: string;
  journals: string[];
  error?: string;
};

export type TaskResult = { id: string; split: Split; tags: string[]; passes: number; trials: TrialResult[] };

export type Summary = {
  tasks: number;
  runs: number;
  passed: number;
  pass_rate: number | null;
  pass_rate_ci95: [number, number] | null;
  mean_score: number | null;
  pass_at_k: Record<string, number | null> | null;
  pass_hat_k: Record<string, number | null> | null;
  mean_steps: number | null;
  mean_tool_errors: number | null;
  mean_duration_ms: number | null;
  harness_errors: number;
  tokens: { input: number; output: number; cache_read: number; cache_write: number; mean_per_run: number | null; p95_per_run: number | null } | null;
  cost_usd: { total: number | null; mean_per_run: number | null; per_successful_task: number | null; notes: string[] } | null;
  stopped_at_cost_cap: boolean;
};

export type SuiteRun = {
  schema: "harnesskit-evals/suite-run/0.1";
  kind: "suite";
  suite: string;
  suite_version: string;
  harness: string;
  mode: Mode;
  /** Sanity runs validate graders with scripted stand-ins. They are never model scores. */
  is_sanity: boolean;
  model: string;
  adapter: string;
  split: Split | "all";
  trials: number;
  provenance: Provenance;
  summary: Summary;
  tasks: TaskResult[];
  out_dir: string;
  not_built: string[];
};

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export async function runSuite(opts: RunOptions): Promise<SuiteRun> {
  if (!opts.sanity && !opts.model) throw new UsageError("run needs --model <provider:model> or --sanity oracle|null");
  if (opts.sanity && opts.model) throw new UsageError("--sanity and --model are mutually exclusive");
  if (opts.sanity && opts.sanity !== "oracle" && opts.sanity !== "null") throw new UsageError(`--sanity must be oracle or null (got ${opts.sanity})`);
  const trials = opts.trials ?? 1;
  if (!Number.isInteger(trials) || trials < 1) throw new UsageError("--trials must be a positive integer");
  const split = opts.split ?? "all";
  if (!["dev", "test", "all"].includes(split)) throw new UsageError("--split must be dev, test or all");

  const suite = loadSuite(opts.suite);
  const driver = DRIVERS[suite.spec.harness];
  if (!driver) throw new Error(`no driver for harness ${suite.spec.harness}`);
  const mode: Mode = opts.sanity === "oracle" ? "sanity:oracle" : opts.sanity === "null" ? "sanity:null" : "model";

  let model: string;
  let adapterName: string;
  let makeAdapter: (task: string, trial: number) => ModelAdapter | null;
  if (mode === "model") {
    model = opts.model!;
    const provider = model.split(":")[0];
    if (provider !== "anthropic" || !model.includes(":")) throw new UsageError(`unsupported model "${model}": only anthropic:<model-id> has an adapter today`);
    const replay = opts.cassette !== undefined && opts.cassetteMode === "replay";
    if (!replay && !process.env["ANTHROPIC_API_KEY"]) throw new UsageError("live runs need ANTHROPIC_API_KEY (or --cassette <dir> --cassette-mode replay)");
    adapterName = opts.cassette ? `anthropic+cassette(${opts.cassetteMode ?? "record"})` : "anthropic";
    const live = replay ? null : new AnthropicAdapter();
    makeAdapter = (task, trial) => (opts.cassette ? new CassetteAdapter(live, resolve(opts.cassette, suite.spec.id, task, `t${trial}.jsonl`), opts.cassetteMode ?? "record") : live);
  } else {
    model = mode === "sanity:oracle" ? ORACLE_MODEL : NULL_MODEL;
    adapterName = mode === "sanity:oracle" ? "scripted-oracle (known-good trajectory)" : "null (submits immediately with empty output)";
    makeAdapter = () => null;
  }

  const label = mode === "model" ? model.replace(/[^\w.-]+/g, "_") : mode.replace(":", "-");
  const outDir = resolve(opts.out ?? join(RUNS_DIR, `${timestamp()}-${suite.spec.id}-${label}`));
  mkdirSync(outDir, { recursive: true });

  const tasks = suite.tasks.filter((t) => (split === "all" || t.spec.split === split) && (!opts.tasks?.length || opts.tasks.includes(t.spec.id)));
  const seeds: number[] = [];
  const results: TaskResult[] = [];
  let spent = 0;
  let stopped = false;

  for (const task of tasks) {
    const tr: TaskResult = { id: task.spec.id, split: task.spec.split, tags: task.spec.tags ?? [], passes: 0, trials: [] };
    results.push(tr);
    for (let trial = 1; trial <= trials; trial++) {
      if (opts.maxCostUsd !== undefined && spent >= opts.maxCostUsd) {
        stopped = true;
        break;
      }
      const seed = trialSeed(suite.spec.id, suite.spec.version, task.spec.id, trial);
      seeds.push(seed);
      const runId = `eval-${task.spec.id}-t${trial}`;
      const dir = join(outDir, "tasks", task.spec.id, `t${trial}`);
      mkdirSync(dir, { recursive: true });
      opts.onProgress?.(`${suite.spec.id}/${task.spec.id} trial ${trial}/${trials} (${mode}) …`);
      const started = performance.now();
      let out: HarnessOutcome | undefined;
      let grade: Grade;
      let error: string | undefined;
      try {
        driver.prepare(task, dir);
        const adapter = mode === "sanity:oracle" ? driver.oracle(task) : mode === "sanity:null" ? new NullAdapter() : makeAdapter(task.spec.id, trial)!;
        out = await driver.run(task, dir, adapter, model, runId);
      } catch (e) {
        error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      }
      try {
        grade = out ? await driver.grade(task, dir, out) : { pass: false, score: 0, details: { error: "harness did not return an outcome" } };
      } catch (e) {
        grade = { pass: false, score: 0, details: { error: `grader failed: ${e instanceof Error ? e.message : String(e)}` } };
      }
      const journals = findJournals(dir);
      const m = metricsOf(journals, { real_usage: mode === "model" });
      if (m.cost_usd !== null) spent += m.cost_usd;
      const t: TrialResult = {
        trial,
        seed,
        run_id: runId,
        outcome: out?.outcome ?? "error",
        ...(out?.reason ? { reason: out.reason.slice(0, 500) } : {}),
        pass: grade.pass,
        score: grade.score,
        grade: grade.details,
        steps: m.steps,
        tool_calls: m.tool_calls,
        tool_errors: m.tool_errors,
        denied: m.denied,
        gate_failures: m.gate_failures,
        usage: mode === "model" ? m.usage : null,
        cost_usd: mode === "model" ? m.cost_usd : null,
        duration_ms: Math.round(performance.now() - started),
        run_dir: repoRel(dir),
        journals: journals.map(repoRel),
        ...(error ? { error } : {}),
      };
      tr.trials.push(t);
      if (t.pass) tr.passes++;
      opts.onProgress?.(`  → ${t.pass ? "PASS" : "fail"} score ${t.score} outcome ${t.outcome}${error ? ` error ${error}` : ""}`);
    }
    if (stopped) break;
  }

  const run: SuiteRun = {
    schema: "harnesskit-evals/suite-run/0.1",
    kind: "suite",
    suite: suite.spec.id,
    suite_version: suite.spec.version,
    harness: suite.spec.harness,
    mode,
    is_sanity: mode !== "model",
    model,
    adapter: adapterName,
    split,
    trials,
    provenance: provenance({
      suite_version: suite.spec.version,
      harness: suite.spec.harness,
      harness_version: driver.version,
      model,
      adapter: adapterName,
      trial_seeds: seeds,
      command: opts.command ?? commandFor(opts),
    }),
    summary: summarize(results, trials, mode, stopped),
    tasks: results,
    out_dir: repoRel(outDir),
    not_built: suite.spec.not_built ?? [],
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify(run, null, 2) + "\n");
  return run;
}

export function commandFor(o: { suite: string; model?: string; sanity?: string; trials?: number; split?: string; cassette?: string; cassetteMode?: string; maxCostUsd?: number }): string {
  return [
    "node ts/src/evals/cli.ts run",
    o.suite,
    o.model ? `--model ${o.model}` : "",
    o.sanity ? `--sanity ${o.sanity}` : "",
    o.trials && o.trials > 1 ? `--trials ${o.trials}` : "",
    o.split && o.split !== "all" ? `--split ${o.split}` : "",
    o.cassette ? `--cassette ${o.cassette} --cassette-mode ${o.cassetteMode ?? "record"}` : "",
    o.maxCostUsd !== undefined ? `--max-cost-usd ${o.maxCostUsd}` : "",
    "--json",
  ]
    .filter(Boolean)
    .join(" ");
}

export function summarize(results: TaskResult[], trials: number, mode: Mode, stopped: boolean): Summary {
  const all = results.flatMap((t) => t.trials);
  const passed = all.filter((t) => t.pass).length;
  const perTask = results.filter((t) => t.trials.length > 0).map((t) => ({ n: t.trials.length, c: t.passes }));
  const ks = [1, 2, 3, 5, 10].filter((k) => k <= trials);
  const real = mode === "model";
  const totals = all.map((t) => (t.usage ? t.usage.input_tokens + t.usage.output_tokens + t.usage.cache_read_tokens + t.usage.cache_write_tokens : 0));
  const costs = all.map((t) => t.cost_usd);
  const costKnown = costs.every((c) => c !== null);
  const totalCost = costKnown ? round(costs.reduce<number>((a, b) => a + (b ?? 0), 0), 6) : null;
  return {
    tasks: results.length,
    runs: all.length,
    passed,
    pass_rate: all.length ? round(passed / all.length) : null,
    pass_rate_ci95: wilson(passed, all.length),
    mean_score: mean(all.map((t) => t.score)),
    pass_at_k: trials > 1 ? Object.fromEntries(ks.map((k) => [String(k), perTaskMean(perTask, k, passAtK)])) : null,
    pass_hat_k: trials > 1 ? Object.fromEntries(ks.map((k) => [String(k), perTaskMean(perTask, k, passHatK)])) : null,
    mean_steps: mean(all.map((t) => t.steps)),
    mean_tool_errors: mean(all.map((t) => t.tool_errors)),
    mean_duration_ms: mean(all.map((t) => t.duration_ms)),
    harness_errors: all.filter((t) => t.error).length,
    tokens: real
      ? {
          input: all.reduce((a, t) => a + (t.usage?.input_tokens ?? 0), 0),
          output: all.reduce((a, t) => a + (t.usage?.output_tokens ?? 0), 0),
          cache_read: all.reduce((a, t) => a + (t.usage?.cache_read_tokens ?? 0), 0),
          cache_write: all.reduce((a, t) => a + (t.usage?.cache_write_tokens ?? 0), 0),
          mean_per_run: mean(totals),
          p95_per_run: percentile(totals, 95),
        }
      : null,
    cost_usd: real
      ? {
          total: totalCost,
          mean_per_run: totalCost !== null && all.length ? round(totalCost / all.length, 6) : null,
          per_successful_task: totalCost !== null && passed ? round(totalCost / passed, 6) : null,
          notes: costKnown ? [] : ["some runs used a model or token class without a recorded price (capabilities/anthropic.json); cost not computed"],
        }
      : null,
    stopped_at_cost_cap: stopped,
  };
}
