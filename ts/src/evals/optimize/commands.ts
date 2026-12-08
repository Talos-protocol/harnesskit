import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_WEIGHTS, metricsFromLift, runOptimize, type Metrics, type OptimizeOptions, type OptimizeState, type Proposal, type Weights } from "./index.ts";

/**
 * The optimize loop wired to commands, so the proposer can be any coding agent
 * CLI and the evaluation can run anywhere (this machine, Modal, a Kaggle task):
 *
 *   proposer.command   runs in the candidate checkout; `{prompt}` is the path of
 *                      the prompt file (the protocol, the history digest, where
 *                      the traces are). It must edit the harness and write
 *                      pending_eval.json: {hypothesis, changes, fix_tasks,
 *                      regression_tasks, observed}.
 *   validate           a shell command in the candidate checkout; exit 0 = ok.
 *   evaluate.command   runs the derived experiment `{experiment}` (the base
 *                      experiment restricted to the dev tasks, `trials` trials)
 *                      and leaves a lift results.json under `{out}`.
 */

export type OptimizeConfig = {
  /** The base lift experiment (its benchmark, agent and model are evaluated). */
  experiment: string;
  dev: string[];
  holdout: string[];
  allowed: string[];
  trials?: number;
  iterations: number;
  min_delta?: number;
  weights?: Weights;
  proposer: { command: string; timeout_min?: number };
  validate?: string;
  evaluate?: { command?: string; timeout_min?: number };
};

export const PROTOCOL = join(import.meta.dirname, "PROPOSER.md");
const DEFAULT_EVALUATE = "node ts/src/evals/cli.ts lift run {experiment} --results-root {out}";

function sh(command: string, cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((done) => {
    const child = spawn("sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    const keep = (b: Buffer) => {
      output = (output + b.toString()).slice(-20_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    // Kill the whole process group on timeout, so no rollout subprocess is orphaned.
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 124, output });
    });
  });
}

const fill = (template: string, vars: Record<string, string>) => template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? `'${vars[k]!.replace(/'/g, "'\\''")}'` : m));

export function loadOptimizeConfig(file: string): OptimizeConfig {
  const c = JSON.parse(readFileSync(file, "utf8")) as OptimizeConfig;
  const problems: string[] = [];
  if (!c.experiment) problems.push("experiment is required");
  if (!Array.isArray(c.dev) || c.dev.length === 0) problems.push("dev must list development task ids");
  if (!Array.isArray(c.holdout)) problems.push("holdout must list held-out task ids (may be empty, but then nothing guards against leakage)");
  if (!Array.isArray(c.allowed) || c.allowed.length === 0) problems.push("allowed must list the path globs the proposer may change");
  if (!c.proposer?.command) problems.push("proposer.command is required");
  if (!(c.iterations > 0)) problems.push("iterations must be positive");
  const both = (c.dev ?? []).filter((t) => (c.holdout ?? []).includes(t));
  if (both.length) problems.push(`tasks in both dev and holdout: ${both.join(", ")}`);
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return c;
}

/** Run the loop described by a config file against the repository `repo`. */
export async function optimizeFromConfig(repo: string, c: OptimizeConfig, onProgress?: (m: string) => void): Promise<OptimizeState> {
  const trials = c.trials ?? 3;
  const base = JSON.parse(readFileSync(resolve(repo, c.experiment), "utf8")) as Record<string, unknown> & { id: string; benchmark: { task_selection: unknown }; sample_size: Record<string, unknown> };
  const evalsDir = join(repo, ".harness", "optimize", "evals");

  const propose: OptimizeOptions["propose"] = async ({ dir, iteration, digest }) => {
    const pending = join(dir, "pending_eval.json");
    rmSync(pending, { force: true });
    const promptFile = join(repo, ".harness", "optimize", `prompt-${String(iteration).padStart(3, "0")}.md`);
    writeFileSync(
      promptFile,
      [
        readFileSync(PROTOCOL, "utf8").trim(),
        "",
        "## This iteration",
        `You are in a fresh copy of the current best harness: ${dir}`,
        `You may change only: ${c.allowed.join(", ")}`,
        `Development tasks (${c.dev.length}), ${trials} trials each. Results and full trajectories of every earlier candidate: ${evalsDir}/<candidate>/ (results.json, trials.jsonl, grades.jsonl, workspaces/**/journal.jsonl).`,
        "",
        "## History",
        digest,
      ].join("\n") + "\n",
    );
    const r = await sh(fill(c.proposer.command, { prompt: promptFile, dir }), dir, (c.proposer.timeout_min ?? 180) * 60_000);
    if (!existsSync(pending)) throw new Error(`the proposer wrote no pending_eval.json (exit ${r.code}): ${r.output.slice(-400)}`);
    const p = JSON.parse(readFileSync(pending, "utf8")) as Proposal;
    rmSync(pending, { force: true });
    if (!p.hypothesis || !Array.isArray(p.fix_tasks) || !Array.isArray(p.regression_tasks)) throw new Error("pending_eval.json needs hypothesis, changes, fix_tasks and regression_tasks");
    return { ...p, changes: p.changes ?? [] };
  };

  const validate: OptimizeOptions["validate"] | undefined = c.validate
    ? async (dir) => {
        const r = await sh(c.validate!, dir, 60 * 60_000);
        return { ok: r.code === 0, output: r.output };
      }
    : undefined;

  const evaluate: OptimizeOptions["evaluate"] = async (dir, ctx): Promise<Metrics> => {
    const id = `opt-${ctx.candidate}`;
    // The base experiment restricted to the dev tasks. A new id: optimizer evaluations never share a pre-registration lock with a reported experiment.
    const derived = { ...base, id, title: `optimize ${ctx.candidate}: ${String(base["title"] ?? base.id)}`, status: "optimizer development evaluation; not a reported result", benchmark: { ...base.benchmark, task_selection: { method: "list", ids: ctx.tasks } }, trials: ctx.trials, seeds: Array.from({ length: ctx.trials }, (_, i) => i + 1), sample_size: { ...base.sample_size, tasks: ctx.tasks.length, trials: ctx.trials }, budget: {} };
    const expFile = join(dir, ".harness", "optimize-eval", `${id}.json`);
    mkdirSync(dirname(expFile), { recursive: true });
    writeFileSync(expFile, JSON.stringify(derived, null, 1) + "\n");
    const out = join(evalsDir, ctx.candidate);
    mkdirSync(out, { recursive: true });
    const r = await sh(fill(c.evaluate?.command ?? DEFAULT_EVALUATE, { experiment: expFile, out, dir }), dir, (c.evaluate?.timeout_min ?? 720) * 60_000);
    const results = [join(out, id, "results.json"), join(out, "results.json")].find(existsSync);
    if (!results) throw new Error(`the evaluation left no results.json under ${out} (exit ${r.code}): ${r.output.slice(-600)}`);
    const parsed = JSON.parse(readFileSync(results, "utf8")) as Parameters<typeof metricsFromLift>[0] & { status?: string };
    if (parsed.status && parsed.status !== "complete") throw new Error(`the evaluation is incomplete (${parsed.status}); a partial dev run is not comparable`);
    return metricsFromLift(parsed, ctx.trials);
  };

  return runOptimize({ repo, iterations: c.iterations, dev: c.dev, holdout: c.holdout, allowed: c.allowed, trials, minDelta: c.min_delta ?? 1, weights: c.weights ?? DEFAULT_WEIGHTS, propose, evaluate, ...(validate ? { validate } : {}), ...(onProgress ? { onProgress } : {}) });
}
