import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runComponentEvals, type ComponentsRun } from "./components/index.ts";
import { LATEST_PATH, RUNS_DIR, repoRel } from "./paths.ts";
import { gitInfo, specVersion } from "./provenance.ts";
import { commandFor, runSuite, type SuiteRun, type Summary } from "./runner.ts";
import { listSuites, loadSuite } from "./suites.ts";

/**
 * `export` writes evals/results/latest.json: the newest component run, the
 * newest sanity runs per suite, and one entry per expected live model —
 * `complete` with its numbers if a model run exists locally, otherwise
 * `pending` with the exact command that produces it. Nothing is estimated.
 */

export type SanityEntry = { summary: Summary; expected: string; ok: boolean; results: string; command: string; date: string; git_sha: string | null; tasks: { id: string; pass: boolean; score: number }[] };
export type ModelEntry = { model: string; status: "pending" | "complete"; command: string; summary?: Summary; results?: string; date?: string; git_sha?: string | null; trials?: number; split?: string };

export type Latest = {
  schema: "harnesskit-evals/latest/0.1";
  generated_at: string;
  provenance: { git_sha: string | null; git_dirty: boolean | null; spec_version: string; date: string; node_version: string; platform: string; command: string };
  honesty: string[];
  components: ComponentsRun | null;
  components_results: string | null;
  suites: {
    id: string;
    version: string;
    harness: string;
    grader: string;
    tasks: number;
    splits: { dev: number; test: number };
    not_built: string[];
    sanity: { oracle: SanityEntry | null; null: SanityEntry | null };
    models: ModelEntry[];
  }[];
  not_built: string[];
};

export const HONESTY_RULES = [
  "Sanity runs (scripted oracle / null model) validate graders; they are never model scores.",
  "Live-model entries are 'pending' until a real run exists; no placeholder, estimated or vendor-reported numbers.",
  "Component (L2) numbers are measured on hand-labelled fixtures whose labels were written before running the component; failures are listed, not tuned away.",
  "Every result carries git sha, spec and suite versions, harness, model, adapter, date, node version and trial seeds, plus a command that reproduces it.",
  "Raw trajectories (journals) are written under each run's directory (evals/results/runs/, not committed); re-run the recorded command to regenerate them.",
];

export const NOT_BUILT = [
  "LLM judge for research-qa (rubric, calibration set, Cohen's kappa); research is graded by required-fact match + citation re-verification only",
  "L4 model matrix, paired bootstrap comparisons and cross-language (Python/Rust) parity runs",
  "Scheduler with per-provider rate limits and concurrency; runs are sequential",
  "Cost dry-run estimates; --max-cost-usd only stops between runs",
  "Resumable job store keyed by job hash; re-running a suite re-runs every task",
  "Failure gallery and failure taxonomy",
  "coding-long suite; orchestration cost relative to the single-agent baseline",
  "Live cassettes: no live model run has been recorded",
];

type AnyRun = SuiteRun | ComponentsRun;

/** Newest results.json in the runs directory matching a predicate (dirs are timestamp-prefixed). */
function newest<T extends AnyRun>(pred: (r: AnyRun) => boolean): { run: T; path: string } | null {
  if (!existsSync(RUNS_DIR)) return null;
  for (const d of readdirSync(RUNS_DIR).sort().reverse()) {
    const p = join(RUNS_DIR, d, "results.json");
    if (!existsSync(p)) continue;
    try {
      const r = JSON.parse(readFileSync(p, "utf8")) as AnyRun;
      if (pred(r)) return { run: r as T, path: repoRel(p) };
    } catch {
      /* skip unreadable */
    }
  }
  return null;
}

export function writeComponentsRun(run: ComponentsRun, out?: string): string {
  const dir = out ?? join(RUNS_DIR, `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-components`);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "results.json");
  writeFileSync(p, JSON.stringify(run, null, 2) + "\n");
  return p;
}

function sanityEntry(found: { run: SuiteRun; path: string } | null, expect: "oracle" | "null"): SanityEntry | null {
  if (!found) return null;
  const r = found.run;
  const rate = r.summary.pass_rate ?? 0;
  return {
    summary: r.summary,
    expected: expect === "oracle" ? "100% (every task solvable and every grader accepts a known-good result)" : "~0% (graders reject an empty submission)",
    ok: expect === "oracle" ? rate === 1 && r.summary.harness_errors === 0 : rate <= 0.05,
    results: found.path,
    command: r.provenance.command,
    date: r.provenance.date,
    git_sha: r.provenance.git_sha,
    tasks: r.tasks.map((t) => ({ id: t.id, pass: t.passes === t.trials.length && t.trials.length > 0, score: t.trials[0]?.score ?? 0 })),
  };
}

export async function exportLatest(opts: { fresh?: boolean; onProgress?: (msg: string) => void } = {}): Promise<Latest> {
  const git = gitInfo();
  let components = opts.fresh ? null : newest<ComponentsRun>((r) => r.kind === "components" && (r as ComponentsRun).results.length >= 8);
  if (!components) {
    const run = await runComponentEvals({ ...(opts.onProgress ? { onProgress: opts.onProgress } : {}) });
    components = { run, path: repoRel(writeComponentsRun(run)) };
  }

  const suites: Latest["suites"] = [];
  for (const s of listSuites()) {
    const spec = loadSuite(s.id).spec;
    const isRun = (mode: string) => (r: AnyRun) => r.kind === "suite" && (r as SuiteRun).suite === s.id && (r as SuiteRun).suite_version === s.version && (r as SuiteRun).mode === mode && (r as SuiteRun).split === "all";
    const sanity: { oracle: SanityEntry | null; null: SanityEntry | null } = { oracle: null, null: null };
    for (const mode of ["oracle", "null"] as const) {
      let found = opts.fresh ? null : newest<SuiteRun>(isRun(`sanity:${mode}`));
      if (!found) {
        const run = await runSuite({ suite: s.id, sanity: mode, ...(opts.onProgress ? { onProgress: opts.onProgress } : {}) });
        found = { run, path: `${run.out_dir}/results.json` };
      }
      sanity[mode] = sanityEntry(found, mode);
    }
    const models: ModelEntry[] = (spec.models ?? []).map((model) => {
      const found = newest<SuiteRun>((r) => r.kind === "suite" && (r as SuiteRun).suite === s.id && (r as SuiteRun).suite_version === s.version && (r as SuiteRun).mode === "model" && (r as SuiteRun).model === model);
      const command = commandFor({ suite: s.id, model, trials: 5, split: "test" });
      if (!found) return { model, status: "pending", command };
      return { model, status: "complete", command: found.run.provenance.command, summary: found.run.summary, results: found.path, date: found.run.provenance.date, git_sha: found.run.provenance.git_sha, trials: found.run.trials, split: found.run.split };
    });
    suites.push({ id: s.id, version: s.version, harness: s.harness, grader: s.grader, tasks: s.tasks, splits: s.splits, not_built: s.not_built, sanity, models });
  }

  const latest: Latest = {
    schema: "harnesskit-evals/latest/0.1",
    generated_at: new Date().toISOString(),
    provenance: { git_sha: git.sha, git_dirty: git.dirty, spec_version: specVersion(), date: new Date().toISOString(), node_version: process.version, platform: `${process.platform}-${process.arch}`, command: `node ts/src/evals/cli.ts export${opts.fresh ? " --fresh" : ""}` },
    honesty: HONESTY_RULES,
    components: components.run,
    components_results: components.path,
    suites,
    not_built: NOT_BUILT,
  };
  mkdirSync(join(LATEST_PATH, ".."), { recursive: true });
  writeFileSync(LATEST_PATH, JSON.stringify(latest, null, 2) + "\n");
  return latest;
}
