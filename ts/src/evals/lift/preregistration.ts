import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalize } from "../../core/jcs.ts";
import { EVALS_DIR, repoRel } from "../paths.ts";
import { gitInfo } from "../provenance.ts";
import { sha256 } from "../components/types.ts";
import { ABLATIONS, LOCKED_FIELDS, type Experiment } from "./types.ts";

/**
 * Pre-registration. The experiment file declares hypotheses, the primary
 * metric, the sample size and the analysis BEFORE anything runs. At the first
 * recorded trial the runner writes a lock with the sha256 of the locked fields
 * (canonical JSON); afterwards it refuses to run, record or analyse if they
 * differ. Changing a registered experiment means registering a new one (new id).
 */

export const EXPERIMENTS_DIR = join(EVALS_DIR, "experiments");

export class PreregistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreregistrationError";
  }
}

export type Lock = { experiment: string; prereg_sha256: string; locked_at: string; git_sha: string | null; file: string };

export function loadExperiment(path: string): Experiment {
  const e = JSON.parse(readFileSync(path, "utf8")) as Experiment;
  const problems = validateExperiment(e);
  if (problems.length) throw new PreregistrationError(`${repoRel(path)} is not a valid pre-registration:\n  - ${problems.join("\n  - ")}`);
  return e;
}

export function validateExperiment(e: Experiment): string[] {
  const p: string[] = [];
  if (e.schema !== "harnesskit-evals/experiment/0.1") p.push(`schema must be harnesskit-evals/experiment/0.1 (got ${String(e.schema)})`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(e.id ?? "")) p.push("id must be kebab-case");
  if (!e.registered_at) p.push("registered_at is required");
  if (!e.benchmark?.id || !e.benchmark.version || !e.benchmark.split) p.push("benchmark.id, .version and .split are required");
  if (!e.agents?.length) p.push("at least one agent is required");
  for (const a of e.agents ?? []) {
    if (a.kind === "cli" && !a.cli) p.push(`agent ${a.id}: kind cli needs cli (codex | claude | agy)`);
    if (a.kind === "embedded" && !a.recipe) p.push(`agent ${a.id}: kind embedded needs recipe`);
    if (!a.conditions?.includes("bare")) p.push(`agent ${a.id}: every agent needs a bare condition (lift is measured against it)`);
    for (const c of a.conditions ?? []) if (c !== "bare" && c !== "harnessed" && !(c.startsWith("ablation:") && ABLATIONS.includes(c.slice(9) as never))) p.push(`agent ${a.id}: unknown condition ${c}`);
  }
  if (!e.models?.length) p.push("at least one model is required");
  if (!Number.isInteger(e.trials) || e.trials < 1) p.push("trials must be a positive integer");
  if (!Array.isArray(e.seeds) || e.seeds.length !== e.trials) p.push("seeds must list one seed per trial");
  if (!e.hypotheses?.length) p.push("at least one hypothesis is required");
  for (const h of e.hypotheses ?? []) {
    const a = e.agents?.find((x) => x.id === h.agent);
    if (!a) p.push(`hypothesis ${h.id}: unknown agent ${h.agent}`);
    else for (const c of h.compare ?? []) if (!a.conditions.includes(c)) p.push(`hypothesis ${h.id}: agent ${h.agent} has no condition ${c}`);
    if (!(h.alpha > 0 && h.alpha < 1)) p.push(`hypothesis ${h.id}: alpha must be in (0, 1)`);
  }
  if (!e.hypotheses?.some((h) => h.confirmatory)) p.push("at least one confirmatory hypothesis is required");
  if (!e.primary_metric?.name) p.push("primary_metric is required");
  if (!e.sample_size || e.sample_size.tasks < 1) p.push("sample_size.tasks is required");
  if (e.benchmark?.task_selection?.n !== undefined && e.sample_size && e.benchmark.task_selection.n !== e.sample_size.tasks) p.push("benchmark.task_selection.n must equal sample_size.tasks");
  if (e.sample_size && e.sample_size.trials !== e.trials) p.push("sample_size.trials must equal trials");
  if (!e.analysis?.bootstrap || !e.analysis.tests?.length) p.push("analysis.tests and analysis.bootstrap are required");
  return p;
}

/** sha256 over the canonical JSON of the locked fields only. */
export function preregHash(e: Experiment): string {
  const locked: Record<string, unknown> = {};
  for (const k of LOCKED_FIELDS) if (e[k] !== undefined) locked[k] = e[k];
  return sha256(canonicalize(locked));
}

export function lockPath(e: Experiment, resultsRoot = join(EXPERIMENTS_DIR, "results")): string {
  return join(resultsRoot, e.id, "prereg.lock.json");
}

export function readLock(e: Experiment, resultsRoot?: string): Lock | null {
  const p = lockPath(e, resultsRoot);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Lock) : null;
}

/** Throw unless the experiment still matches its lock (no lock yet: fine). */
export function assertUnchanged(e: Experiment, file: string, resultsRoot?: string): string {
  const h = preregHash(e);
  const lock = readLock(e, resultsRoot);
  if (lock && lock.prereg_sha256 !== h) {
    throw new PreregistrationError(
      `${repoRel(file)}: locked fields changed after the first result was recorded (lock ${lock.prereg_sha256.slice(0, 12)} at ${lock.locked_at}, now ${h.slice(0, 12)}). ` +
        `Hypotheses, primary metric, sample size and analysis cannot change once results exist; register a new experiment id instead.`,
    );
  }
  return h;
}

/** Write the lock if absent (called just before the first trial record is written). */
export function ensureLock(e: Experiment, file: string, resultsRoot?: string): Lock {
  const h = assertUnchanged(e, file, resultsRoot);
  const existing = readLock(e, resultsRoot);
  if (existing) return existing;
  const lock: Lock = { experiment: e.id, prereg_sha256: h, locked_at: new Date().toISOString(), git_sha: gitInfo().sha, file: repoRel(file) };
  const p = lockPath(e, resultsRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(lock, null, 2) + "\n", { flag: "wx" });
  return lock;
}
