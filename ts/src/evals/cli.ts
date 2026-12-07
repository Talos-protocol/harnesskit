import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CassetteMode } from "../adapters/cassette.ts";
import { COMPONENT_EVALS, runComponentEvals } from "./components/index.ts";
import { exportLatest, writeComponentsRun } from "./export.ts";
import { LATEST_PATH, repoRel } from "./paths.ts";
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
 *   node ts/src/evals/cli.ts components [--json] [--only <id>[,<id>…]] [--out <dir>]
 *   node ts/src/evals/cli.ts report [<results.json>]
 *   node ts/src/evals/cli.ts export [--fresh] [--json]
 *
 * Exit codes: 0 everything ran (even if tasks failed), 2 usage error, 1 internal error.
 * With --json the result goes to stdout as JSON; progress always goes to stderr.
 */

const USAGE = `usage:
  evals list [--json]
  evals run <suite> (--model <provider:model> | --sanity oracle|null) [--trials N] [--split dev|test|all]
            [--json] [--out <dir>] [--task <id,...>] [--cassette <dir> [--cassette-mode record|replay]] [--max-cost-usd <usd>]
  evals components [--json] [--only <id,...>] [--out <dir>]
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
  help: { type: "boolean", short: "h", default: false },
} as const;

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
      const components = COMPONENT_EVALS.map((c) => ({ id: c.id, title: c.title, component: c.component }));
      const text = [
        "L3 task suites:",
        ...suites.map((s) => `  ${s.id.padEnd(24)} v${s.version}  ${s.harness.padEnd(8)} ${String(s.tasks).padStart(2)} tasks (dev ${s.splits.dev}, test ${s.splits.test})  grader: ${s.grader}`),
        "",
        "L2 component evals:",
        ...components.map((c) => `  ${c.id.padEnd(30)} ${c.title}`),
      ].join("\n");
      emit(v.json, { suites, components }, text);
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
    case "components": {
      const only = v.only?.split(",").filter(Boolean);
      if (only?.length) {
        const unknown = only.filter((o) => !COMPONENT_EVALS.some((c) => c.id === o || c.id.startsWith(o)));
        if (unknown.length) throw new UsageError(`unknown component eval(s): ${unknown.join(", ")}`);
      }
      const run = await runComponentEvals({ ...(only?.length ? { only } : {}), onProgress: progress });
      const path = writeComponentsRun(run, v.out ? resolve(v.out) : undefined);
      progress(`results: ${repoRel(path)}`);
      emit(v.json, run, renderReport(run));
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
  } else {
    process.stderr.write(`internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exitCode = 1;
  }
}
