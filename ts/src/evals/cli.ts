import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BENCHMARKS } from "./external/index.ts";
import { loadExperiment, preregHash, PreregistrationError, readLock } from "./lift/preregistration.ts";
import { renderLift } from "./lift/report.ts";
import { analyzeExperiment, gradePending, mergeShards, RESULTS_ROOT, runExperiment, selectTasks } from "./lift/runner.ts";
import { agentModels, NotBuiltError } from "./lift/types.ts";
import { listSuites, UnknownSuiteError } from "./suites.ts";

/**
 * HarnessKit eval CLI: pre-registered lift experiments on public benchmarks. The harness under
 * test is the Rust engine (`harnesskit`), embedded ("engine" agents) or in host mode under a
 * CLI agent; this tool runs, grades and analyses, and drives no model itself.
 *
 *   node ts/src/evals/cli.ts list [--json]
 *   node ts/src/evals/cli.ts lift validate|plan|run|merge|grade|analyze <experiment.json> [--allow-partial] [--limit N] [--json]
 *
 * Exit codes: 0 everything ran (even if tasks failed), 2 usage error, 1 internal error,
 * 4 not runnable here (a NotBuilt prerequisite: a missing key, CLI or benchmark install),
 * 5 pre-registration violation. With --json the result goes to stdout as JSON; progress
 * always goes to stderr.
 */

class UsageError extends Error {}

const USAGE = `usage:
  evals list [--json]
  evals lift validate <experiment.json>     check the pre-registration; print its locked-field sha256
  evals lift plan <experiment.json>         + resolve the task selection and pre-flight every agent/condition
  evals lift run <experiment.json> [--allow-partial] [--limit N] [--results-root DIR] [--shard I/N]
  evals lift merge <experiment.json> --from <shard root> [--from ...] [--results-root DIR]
  evals lift grade <experiment.json>        grade recorded trials with the official grader
  evals lift analyze <experiment.json>      re-run the registered analysis on recorded trials`;

const OPTIONS = {
  json: { type: "boolean", default: false },
  "allow-partial": { type: "boolean", default: false },
  limit: { type: "string" },
  "results-root": { type: "string" },
  shard: { type: "string" },
  from: { type: "string", multiple: true },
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
    case "list": {
      const suites = listSuites();
      const benchmarks = Object.keys(BENCHMARKS);
      const text = ["Benchmarks (lift experiments):", ...benchmarks.map((x) => `  ${x}`), "", "Internal task suites:", ...suites.map((x) => `  ${x.id.padEnd(24)} v${x.version}  ${x.harness.padEnd(8)} ${String(x.tasks).padStart(2)} tasks`)].join("\n");
      emit(v.json, { benchmarks, suites }, text);
      return 0;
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
        emit(v.json, res, renderLift(res));
        return 0;
      }
      const root = v["results-root"] ? resolve(v["results-root"]) : RESULTS_ROOT;
      if (sub === "merge") {
        // lift merge <experiment.json> --from <shard root> [--from ...] [--results-root DIR]
        const res = await mergeShards({ file, shardRoots: (v.from ?? []).map((d) => resolve(d)), resultsRoot: root, onProgress: progress });
        emit(v.json, res, renderLift(res));
        return 0;
      }
      if (sub === "grade") {
        const bench = BENCHMARKS[e.benchmark.id]!();
        const n = await gradePending(e, bench, join(root, e.id), progress);
        progress(`graded ${n} trials`);
      }
      const res = await analyzeExperiment(file, root);
      emit(v.json, res, renderLift(res));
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
  } else if (e instanceof PreregistrationError) {
    process.stderr.write(`refused: ${e.message}\n`);
    process.exitCode = 5;
  } else {
    process.stderr.write(`internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exitCode = 1;
  }
}
