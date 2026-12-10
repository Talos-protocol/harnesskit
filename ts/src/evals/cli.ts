import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CassetteMode } from "../adapters/cassette.ts";
import { COMPONENT_EVALS, runComponentEvals, type ComponentResult } from "./components/index.ts";
import { FrozenFixtureError } from "./components/types.ts";
import { exportLatest, writeComponentsRun } from "./export.ts";
import { BENCHMARKS } from "./external/index.ts";
import { loadExperiment, preregHash, PreregistrationError, readLock } from "./lift/preregistration.ts";
import { analyzeExperiment, gradePending, mergeShards, RESULTS_ROOT, runExperiment, selectTasks } from "./lift/runner.ts";
import { agentModels, NotBuiltError } from "./lift/types.ts";
import { LATEST_PATH, REPO_ROOT, repoRel } from "./paths.ts";
import { checkAgainstBaseline, renderCheck } from "./regression.ts";
import { renderReport } from "./report.ts";
import { runSuite, UsageError } from "./runner.ts";
import { listSuites, UnknownSuiteError, type Split } from "./suites.ts";


/**
 * HarnessKit eval CLI. This surface is a contract: the product CLI shells out to it.
 *
 *   node ts/src/evals/cli.ts list [--json]
 *   node ts/src/evals/cli.ts run <suite> (--model <provider:model> | --sanity oracle|null)
 *        [--trials N] [--split dev|test|all] [--json] [--out <dir>] [--task <id>[,<id>…]]
 *        [--cassette <dir> [--cassette-mode record|replay]] [--max-cost-usd <usd>]
 *   node ts/src/evals/cli.ts components [--json] [--only <id,…>] [--split dev,test] [--crash-stride N] [--skip-crash] [--out <dir>]
 *   node ts/src/evals/cli.ts check [same flags as components] [--baseline <latest.json>]
 *   node ts/src/evals/cli.ts lift validate|plan|run|grade|analyze <experiment.json> [--allow-partial] [--limit N] [--json]
 *   node ts/src/evals/cli.ts report [<results.json>]
 *   node ts/src/evals/cli.ts export [--fresh] [--json]
 *
 * Exit codes: 0 everything ran (even if tasks failed), 2 usage error, 1 internal error,
 * 3 regression (`check`), 4 not runnable here (a NotBuilt prerequisite: a missing key,
 * CLI, MCP server or benchmark install), 5 pre-registration violation.
 * With --json the result goes to stdout as JSON; progress always goes to stderr.
 */

const USAGE = `usage:
  evals list [--json]
  evals run <suite> (--model <provider:model> | --sanity oracle|null) [--trials N] [--split dev|test|all]
            [--json] [--out <dir>] [--task <id,...>] [--cassette <dir> [--cassette-mode record|replay]] [--max-cost-usd <usd>]
  evals components [--json] [--only <id,...>] [--split dev,test] [--crash-stride N] [--skip-crash] [--out <dir>]
  evals check      [--only <id,...>] [--split dev,test] [--crash-stride N] [--skip-crash] [--baseline <latest.json>] [--json]
                   (exit 3 on a regression against the committed latest.json)
  evals lift validate <experiment.json>     check the pre-registration; print its locked-field sha256
  evals lift plan <experiment.json>         + resolve the task selection and pre-flight every agent/condition
  evals lift run <experiment.json> [--allow-partial] [--limit N] [--results-root DIR] [--shard I/N]
  evals lift merge <experiment.json> --from <shard root> [--from ...] [--results-root DIR]
  evals optimize <config.json> [--iterations N]      harness optimize loop: propose one change, score on dev, promote above the margin
  evals lift grade <experiment.json>        grade recorded trials with the official grader
  evals lift analyze <experiment.json>      re-run the registered analysis on recorded trials
  evals report [<results.json>]          (default: evals/results/latest.json)
  evals export [--fresh] [--json]        (writes evals/results/latest.json)`;

const OPTIONS = {
  json: { type: "boolean", default: false },
  model: { type: "string" },
  sanity: { type: "string" },
  trials: { type: "string" },
  split: { type: "string" },
  out: { type: "string" },
  task: { type: "string" },
  only: { type: "string" },
  cassette: { type: "string" },
  "cassette-mode": { type: "string" },
  "max-cost-usd": { type: "string" },
  fresh: { type: "boolean", default: false },
  "crash-stride": { type: "string" },
  "skip-crash": { type: "boolean", default: false },
  baseline: { type: "string" },
  "allow-partial": { type: "boolean", default: false },
  limit: { type: "string" },
  "results-root": { type: "string" },
  shard: { type: "string" },
  from: { type: "string", multiple: true },
  iterations: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const;

/** "2/8" → the third of eight shards (0-based index 2). */
function shardOf(v: string | undefined): { index: number; count: number } | undefined {
  if (!v) return undefined;
  const m = /^(\d+)\/(\d+)$/.exec(v);
  if (!m || Number(m[1]) >= Number(m[2])) throw new Error(`--shard takes INDEX/COUNT with 0 <= INDEX < COUNT, got ${v}`);
  return { index: Number(m[1]), count: Number(m[2]) };
}

const progress = (msg: string) => process.stderr.write(`${msg}\n`);
const emit = (json: boolean, data: unknown, text: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values: v, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (v.help || !cmd) {
    process.stdout.write(`${USAGE}\n`);
    return cmd || v.help ? 0 : 2;
  }

  switch (cmd) {
    case "optimize": {
      // evals optimize <config.json> [--iterations N]: the harness optimize loop (evals/optimize/index.ts).
      const cfgFile = rest[0];
      if (!cfgFile) throw new Error("usage: evals optimize <config.json> [--iterations N]");
      const { loadOptimizeConfig, optimizeFromConfig } = await import("./optimize/commands.ts");
      const { historyDigest } = await import("./optimize/index.ts");
      const cfg = loadOptimizeConfig(resolve(cfgFile));
      if (v.iterations !== undefined) cfg.iterations = Number(v.iterations);
      const state = await optimizeFromConfig(REPO_ROOT, cfg, progress);
      emit(v.json, state, historyDigest(state, cfg.weights));
      return 0;
    }
    case "list": {
      const suites = listSuites();
      const components = COMPONENT_EVALS.map((c) => ({ id: c.id, title: c.title, component: c.component, splits: c.splits }));
      const benchmarks = Object.keys(BENCHMARKS);
      const text = [
        "L3 task suites:",
        ...suites.map((s) => `  ${s.id.padEnd(24)} v${s.version}  ${s.harness.padEnd(8)} ${String(s.tasks).padStart(2)} tasks (dev ${s.splits.dev}, test ${s.splits.test})  grader: ${s.grader}`),
        "",
        "L2 component evals:",
        ...components.map((c) => `  ${c.id.padEnd(30)} [${c.splits.join(",")}] ${c.title}`),
        "",
        "Public benchmark adapters (lift experiments):",
        ...benchmarks.map((b) => `  ${b}`),
      ].join("\n");
      emit(v.json, { suites, components, benchmarks }, text);
      return 0;
    }
    case "run": {
      const suite = rest[0];
      if (!suite) throw new UsageError("run needs a suite id (see `list`)");
      const trials = v.trials !== undefined ? Number(v.trials) : 1;
      const maxCost = v["max-cost-usd"] !== undefined ? Number(v["max-cost-usd"]) : undefined;
      if (maxCost !== undefined && !(maxCost >= 0)) throw new UsageError("--max-cost-usd must be a non-negative number");
      if (v["cassette-mode"] && !["record", "replay"].includes(v["cassette-mode"])) throw new UsageError("--cassette-mode must be record or replay");
      const run = await runSuite({
        suite,
        ...(v.model ? { model: v.model } : {}),
        ...(v.sanity ? { sanity: v.sanity as "oracle" | "null" } : {}),
        trials,
        split: (v.split ?? "all") as Split | "all",
        ...(v.out ? { out: resolve(v.out) } : {}),
        ...(v.task ? { tasks: v.task.split(",") } : {}),
        ...(v.cassette ? { cassette: resolve(v.cassette), cassetteMode: (v["cassette-mode"] ?? "record") as CassetteMode } : {}),
        ...(maxCost !== undefined ? { maxCostUsd: maxCost } : {}),
        onProgress: progress,
      });
      emit(v.json, run, renderReport(run));
      return 0;
    }
    case "components":
    case "check": {
      const only = v.only?.split(",").filter(Boolean);
      if (only?.length) {
        const unknown = only.filter((o) => !COMPONENT_EVALS.some((c) => c.id === o || c.id.startsWith(o)));
        if (unknown.length) throw new UsageError(`unknown component eval(s): ${unknown.join(", ")}`);
      }
      const splits = v.split ? v.split.split(",") : undefined;
      if (splits && !splits.every((s) => s === "dev" || s === "test")) throw new UsageError("--split takes dev, test or dev,test");
      const stride = v["crash-stride"] !== undefined ? Number(v["crash-stride"]) : undefined;
      if (stride !== undefined && !(Number.isInteger(stride) && stride >= 1)) throw new UsageError("--crash-stride must be a positive integer");
      const run = await runComponentEvals({
        ...(only?.length ? { only } : {}),
        ...(splits ? { splits: splits as ("dev" | "test")[] } : {}),
        ...(stride ? { crashStride: stride } : {}),
        ...(v["skip-crash"] ? { skipCrash: true } : {}),
        onProgress: progress,
      });
      const path = writeComponentsRun(run, v.out ? resolve(v.out) : undefined);
      progress(`results: ${repoRel(path)}`);
      if (cmd === "components") {
        emit(v.json, run, renderReport(run));
        return 0;
      }
      const basePath = resolve(v.baseline ?? LATEST_PATH);
      if (!existsSync(basePath)) throw new UsageError(`no baseline at ${basePath}`);
      const base = JSON.parse(readFileSync(basePath, "utf8")) as { components?: { results: ComponentResult[]; dev_results?: ComponentResult[] } | null };
      if (!base.components) throw new UsageError(`${basePath} has no components section`);
      const report = checkAgainstBaseline(run, base.components);
      emit(v.json, report, renderCheck(report));
      return report.ok ? 0 : 3;
    }
    case "lift": {
      const [sub, file] = rest;
      if (!sub || !file || !["validate", "plan", "run", "merge", "grade", "analyze"].includes(sub)) throw new UsageError("lift needs validate|plan|run|merge|grade|analyze and an experiment file");
      if (!existsSync(file)) throw new UsageError(`no experiment file at ${file}`);
      const e = loadExperiment(resolve(file));
      if (sub === "validate") {
        const lock = readLock(e);
        const out = { experiment: e.id, valid: true, prereg_sha256: preregHash(e), locked: lock !== null, lock };
        emit(v.json, out, `${e.id}: valid pre-registration · locked-field sha256 ${out.prereg_sha256}${lock ? ` · LOCKED at ${lock.locked_at} (${lock.prereg_sha256 === out.prereg_sha256 ? "unchanged" : "CHANGED: runs will be refused"})` : " · not locked (no results recorded)"}`);
        return lock && lock.prereg_sha256 !== out.prereg_sha256 ? 5 : 0;
      }
      if (sub === "plan") {
        const bench = BENCHMARKS[e.benchmark.id]?.();
        if (!bench) throw new NotBuiltError(`no adapter for benchmark ${e.benchmark.id}`);
        const tasks = selectTasks(await bench.tasks(), e.benchmark.task_selection);
        const { makeAgent } = await import("./lift/runner.ts");
        const cells: { agent: string; condition: string; model: string; runnable: boolean; reason?: string }[] = [];
        for (const a of e.agents)
          for (const m of agentModels(e, a))
            for (const c of a.conditions) {
              try {
                await makeAgent(a).check(c, m);
                cells.push({ agent: a.id, condition: c, model: m, runnable: true });
              } catch (err) {
                cells.push({ agent: a.id, condition: c, model: m, runnable: false, reason: (err as Error).message });
              }
            }
        const out = { experiment: e.id, prereg_sha256: preregHash(e), benchmark: bench.version, tasks: tasks.map((t) => t.id), cells };
        emit(v.json, out, [`${e.id} · ${bench.version} · ${tasks.length} tasks: ${tasks.map((t) => t.id).join(" ")}`, ...cells.map((c) => `  ${c.runnable ? "ready  " : "BLOCKED"} ${c.agent}/${c.condition}@${c.model}${c.reason ? ` — ${c.reason}` : ""}`)].join("\n"));
        return 0;
      }
      if (sub === "run") {
        const limit = v.limit !== undefined ? Number(v.limit) : undefined;
        const res = await runExperiment({ file, allowPartial: v["allow-partial"], ...(limit !== undefined ? { limit } : {}), ...(v["results-root"] ? { resultsRoot: resolve(v["results-root"]) } : {}), ...(shardOf(v.shard) ? { shard: shardOf(v.shard)! } : {}), onProgress: progress });
        emit(v.json, res, renderReport(res));
        return 0;
      }
      const root = v["results-root"] ? resolve(v["results-root"]) : RESULTS_ROOT;
      if (sub === "merge") {
        // lift merge <experiment.json> --from <shard root> [--from ...] [--results-root DIR]
        const res = await mergeShards({ file, shardRoots: (v.from ?? []).map((d) => resolve(d)), resultsRoot: root, onProgress: progress });
        emit(v.json, res, renderReport(res));
        return 0;
      }
      if (sub === "grade") {
        const bench = BENCHMARKS[e.benchmark.id]!();
        const n = await gradePending(e, bench, join(root, e.id), progress);
        progress(`graded ${n} trials`);
      }
      const res = await analyzeExperiment(file, root);
      emit(v.json, res, renderReport(res));
      return 0;
    }
    case "report": {
      const p = resolve(rest[0] ?? LATEST_PATH);
      if (!existsSync(p)) throw new UsageError(`no results at ${p}${rest[0] ? "" : " (run `export` first)"}`);
      let data;
      try {
        data = JSON.parse(readFileSync(p, "utf8"));
      } catch (e) {
        throw new UsageError(`${p} is not valid JSON: ${(e as Error).message}`);
      }
      try {
        process.stdout.write(`${renderReport(data)}\n`);
      } catch (e) {
        throw new UsageError(`${p}: ${(e as Error).message}`);
      }
      return 0;
    }
    case "export": {
      const latest = await exportLatest({ fresh: v.fresh, onProgress: progress });
      progress(`wrote ${repoRel(LATEST_PATH)}`);
      emit(v.json, latest, renderReport(latest));
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError || e instanceof UnknownSuiteError) {
    process.stderr.write(`error: ${e.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
  } else if (e instanceof NotBuiltError) {
    process.stderr.write(`not runnable here: ${e.message}\n`);
    process.exitCode = 4;
  } else if (e instanceof PreregistrationError || e instanceof FrozenFixtureError) {
    process.stderr.write(`refused: ${e.message}\n`);
    process.exitCode = 5;
  } else {
    process.stderr.write(`internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exitCode = 1;
  }
}
