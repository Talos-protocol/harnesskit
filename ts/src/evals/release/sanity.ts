/**
 * Release tier A: grader sanity on the exact tasks the release suite plucked (design doc 23 §3).
 *
 *   node ts/src/evals/release/sanity.ts [--json]
 *
 * For every harness in evals/release/suite.json (holdout and dev tasks) the benchmark's own grader
 * must resolve the known-good answers (the oracle: gold answer, gold files, reference solution) and
 * must resolve none of the empty answers (the null model). A task that fails either is broken for
 * grading: it would count against every arm alike, or for every arm alike, and hides real
 * differences (outcome validity, Agentic Benchmark Checklist). No model, no network.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BENCHMARKS } from "../external/index.ts";
import { REPO_ROOT } from "../paths.ts";
import type { Benchmark, Prediction } from "../lift/types.ts";

type Slice = { benchmark: string; dev_benchmark?: string; holdout: string[]; dev: { discriminative: string[]; regression: string[] } };
type Suite = { salt: string; harnesses: Record<string, Slice> };

export type SanityRow = { harness: string; benchmark: string; tasks: number; oracle_resolved: number; null_resolved: number; broken: { task: string; why: string }[] };

/** The empty answer in each benchmark's prediction format. */
function nullPrediction(bench: string, task: string): Prediction {
  if (bench.startsWith("musique")) return { task, payload: { source: "none", answer: null } };
  if (bench === "swe-bench-lite-loc") return { task, payload: { source: "none", files: [] } };
  return { task, payload: { files: {} } };
}

async function check(harness: string, benchId: string, ids: string[]): Promise<SanityRow> {
  const make = BENCHMARKS[benchId];
  if (!make) throw new Error(`unknown benchmark ${benchId}`);
  const bench: Benchmark = make();
  const all = await bench.tasks();
  const tasks = all.filter((t) => ids.includes(t.id));
  const missing = ids.filter((id) => !tasks.some((t) => t.id === id));
  const broken: SanityRow["broken"] = missing.map((task) => ({ task, why: "not served by the benchmark adapter" }));
  if (!bench.oracle) throw new Error(`${benchId} has no oracle`);
  const out = { runId: "release-sanity", outDir: "" };
  const oracle = await bench.grade(await bench.oracle(tasks), out);
  const empty = await bench.grade(
    tasks.map((t) => nullPrediction(benchId, t.id)),
    out,
  );
  for (const g of oracle) if (!g.pass) broken.push({ task: g.task, why: "the oracle answer does not pass" });
  for (const g of empty) if (g.pass) broken.push({ task: g.task, why: "the empty answer passes" });
  return { harness, benchmark: benchId, tasks: tasks.length, oracle_resolved: oracle.filter((g) => g.pass).length, null_resolved: empty.filter((g) => g.pass).length, broken };
}

export async function releaseSanity(suitePath = join(REPO_ROOT, "evals", "release", "suite.json")): Promise<SanityRow[]> {
  const suite = JSON.parse(readFileSync(suitePath, "utf8")) as Suite;
  const rows: SanityRow[] = [];
  for (const [harness, s] of Object.entries(suite.harnesses)) {
    rows.push(await check(harness, s.benchmark, s.holdout));
    const dev = [...s.dev.discriminative, ...s.dev.regression];
    if (dev.length) rows.push(await check(`${harness}/dev`, s.dev_benchmark ?? s.benchmark, dev));
  }
  return rows;
}

if (import.meta.main) {
  const rows = await releaseSanity();
  if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 1));
  else for (const r of rows) console.log(`${r.harness.padEnd(16)} ${r.benchmark.padEnd(22)} tasks ${String(r.tasks).padStart(3)}  oracle ${r.oracle_resolved}/${r.tasks}  null ${r.null_resolved}/${r.tasks}${r.broken.length ? `  BROKEN ${r.broken.map((b) => `${b.task} (${b.why})`).join(", ")}` : ""}`);
  process.exitCode = rows.some((r) => r.broken.length) ? 3 : 0;
}
