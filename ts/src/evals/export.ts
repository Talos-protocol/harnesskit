import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runComponentEvals, type ComponentsRun } from "./components/index.ts";
import { externalSanityResults, type ExternalSanity } from "./external/index.ts";
import { EXPERIMENTS_DIR } from "./lift/preregistration.ts";
import { experimentStatus } from "./lift/runner.ts";
import { LATEST_PATH, RESULTS_DIR, RUNS_DIR, repoRel } from "./paths.ts";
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
  schema: "harnesskit-evals/latest/0.2";
  generated_at: string;
  provenance: { git_sha: string | null; git_dirty: boolean | null; spec_version: string; date: string; node_version: string; platform: string; command: string };
  honesty: string[];
  /** Tier 1: pre-registered harness-lift experiments on public benchmarks (headline). */
  lift: ReturnType<typeof experimentStatus>[];
  /** Benchmark wiring sanity (oracle / gold runs of the official graders); never model scores. */
  external: ExternalSanity[];
  /** Tier 2: component evals. `results` is the frozen TEST split; `dev_results` the dev split. */
  components: ComponentsRun | null;
  components_results: string | null;
  /** Earlier results kept when fixtures or metrics changed (evals/results/history/). */
  history: string[];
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
  "Component (L2) headline numbers are on frozen held-out TEST splits (sha256 in evals/components/FROZEN.md), built from public data or documented generators before any component ran on them. DEV numbers are on the fixtures the fixes were developed against and are reported beside them, never instead of them. Failures are listed, not tuned away.",
  "Harness lift is measured only by pre-registered experiments (evals/experiments/): hypotheses, primary metric, sample size and analysis are locked at the first recorded result; bare and harnessed run the same tasks with the same model and are compared pairwise.",
  "Every result carries git sha, spec and suite versions, harness, model, adapter, date, node version and trial seeds, plus a command that reproduces it.",
  "Raw trajectories (journals) are written under each run's directory (evals/results/runs/, not committed); re-run the recorded command to regenerate them.",
];

export const NOT_BUILT = [
  "LLM judge for research-qa (rubric, calibration set, Cohen's kappa); research is graded by required-fact match + citation re-verification only",
  "L4 model matrix and cross-language (Python/Rust) parity runs (paired bootstrap and McNemar exist for lift experiments)",
  "HarnessKit MCP server: the harnessed condition for headless CLI agents (codex, claude, agy) is a stub until it lands",
  "Ablation switches (gates off, guards off, phases off) in the recipe API; ablation conditions fail fast until the kernel exposes them",
  "Model adapters other than Anthropic for the embedded loop (the adapters wave adds them under ts/src/adapters/)",
  "Graded false-block classification for gates (blocked candidates are recorded, not yet graded on their own)",
  "Entailment judge for research.claim_support (only a lexical relevance floor exists)",
  "Scheduler with per-provider rate limits and concurrency; runs are sequential",
  "Cost dry-run estimates; --max-cost-usd only stops between runs",
  "Resumable job store keyed by job hash; re-running a suite re-runs every task",
  "Failure gallery and failure taxonomy",
  "coding-long suite; orchestration cost relative to the single-agent baseline",
  "Live cassettes: no live model run has been recorded",
  "Lift experiments: the first one (lift-swtbench-lite-pilot) is pre-registered and not run; no model has been in the loop yet",
];

const HISTORY_DIR = join(RESULTS_DIR, "history");

type AnyRun = SuiteRun | ComponentsRun;

/** A components run usable as the published snapshot: both splits, every eval, crash/resume unsampled. */
function fullComponentsRun(r: AnyRun): boolean {
  const c = r as ComponentsRun;
  return c.kind === "components" && c.schema === "harnesskit-evals/components/0.2" && c.dev_results?.length > 0 && c.results.length >= 9 && c.results.some((x) => x.id === "durable.crash_resume" && !x.sample);
}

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
  let components = opts.fresh ? null : newest<ComponentsRun>(fullComponentsRun);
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

  const lift = existsSync(EXPERIMENTS_DIR)
    ? readdirSync(EXPERIMENTS_DIR).filter((f) => f.endsWith(".json")).sort().map((f) => experimentStatus(join(EXPERIMENTS_DIR, f)))
    : [];
  const history = existsSync(HISTORY_DIR) ? readdirSync(HISTORY_DIR).filter((f) => f.endsWith(".json")).sort().map((f) => repoRel(join(HISTORY_DIR, f))) : [];
  const latest: Latest = {
    schema: "harnesskit-evals/latest/0.2",
    generated_at: new Date().toISOString(),
    provenance: { git_sha: git.sha, git_dirty: git.dirty, spec_version: specVersion(), date: new Date().toISOString(), node_version: process.version, platform: `${process.platform}-${process.arch}`, command: `node ts/src/evals/cli.ts export${opts.fresh ? " --fresh" : ""}` },
    honesty: HONESTY_RULES,
    lift,
    external: externalSanityResults(),
    components: components.run,
    components_results: components.path,
    history,
    suites,
    not_built: NOT_BUILT,
  };
  mkdirSync(join(LATEST_PATH, ".."), { recursive: true });
  writeFileSync(LATEST_PATH, JSON.stringify(latest, null, 2) + "\n");
  return latest;
}
