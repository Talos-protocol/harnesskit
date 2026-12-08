import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The harness optimize loop: improve the harness, not the model.
 *
 * Design after J. Niklaus, "Don't Train the Model, Evolve the Harness" (2026)
 * and Meta-Harness (Lee et al., 2026); see docs/design/17-adaptive-harness.md.
 *
 *   proposer  a coding agent that reads the run history and adds ONE mechanism
 *             to an exact copy of the best harness so far (the frontier)
 *   scaffold  this file: plain code that checks the change, scores it on a
 *             development split over several trials, and keeps it only when
 *             the objective beats the incumbent by a margin
 *
 * Rules the scaffold enforces, whatever the proposer does:
 *   - one compounding frontier: each candidate is a git branch forked from the
 *     frontier branch, so an accepted mechanism is inherited by all later ones;
 *   - changes only inside the allowed paths (the harness, never the graders);
 *   - no mention of a held-out task anywhere in the change (leakage), and no
 *     mention of a development task either (task-specific hints do not transfer);
 *   - validation (typecheck and unit tests) passes before any model is called;
 *   - the incumbent is re-scored from its stored raw metrics under the current
 *     objective, so a changed weight never compares two different formulas;
 *   - the loop is resumable: state is written after every decision.
 */

export type Metrics = {
  /** Fraction of development trials that passed the benchmark's own grader. */
  pass_rate: number;
  tokens_per_task: number;
  wall_s_per_task: number;
  tasks: number;
  trials: number;
  per_task: Record<string, number>;
};

/** Objective weights: points lost per million tokens per task, and per minute per task. Quality dominates by design. */
export type Weights = { tokens: number; time: number };
export const DEFAULT_WEIGHTS: Weights = { tokens: 0.25, time: 0.2 };

/** Pass rate in points, minus small penalties for tokens and wall time (so a marginal gain cannot buy a much slower, costlier harness). */
export function objective(m: Metrics, w: Weights = DEFAULT_WEIGHTS): number {
  return Math.round((m.pass_rate * 100 - (m.tokens_per_task / 1e6) * w.tokens - (m.wall_s_per_task / 60) * w.time) * 1000) / 1000;
}

export type Proposal = {
  /** Why this change should help, in one or two sentences. */
  hypothesis: string;
  /** Files changed. */
  changes: string[];
  /** Development tasks the change should fix, and ones it must not break. */
  fix_tasks: string[];
  regression_tasks: string[];
  /** What the proposer observed in the traces that led to the hypothesis. */
  observed?: string;
};

export type Candidate = {
  id: string;
  iteration: number;
  parent: string | null;
  branch: string;
  status: "baseline" | "promoted" | "rejected" | "invalid";
  reason?: string;
  proposal?: Proposal;
  files?: string[];
  metrics?: Metrics;
  at: string;
};

export type OptimizeState = { schema: "harnesskit-evals/optimize/0.1"; iteration: number; frontier: string; candidates: Candidate[] };

export type OptimizeOptions = {
  /** The git repository holding the harness. */
  repo: string;
  /** Run until this many iterations have been evaluated in total (a relaunch continues the count). */
  iterations: number;
  /** Development task ids (the loop optimizes on these) and held-out ids (never read; used for the leakage check). */
  dev: string[];
  holdout: string[];
  /** Path globs the proposer may change, e.g. ["ts/src/recipes/**", "ts/src/kernel/**", "skills/**"]. */
  allowed: string[];
  trials: number;
  /** Points the objective must improve by to promote (default 1: just above the noise left after three trials). */
  minDelta?: number;
  weights?: Weights;
  /** Change the candidate checkout (`dir`) and say what was done. */
  propose: (ctx: { dir: string; iteration: number; digest: string; state: OptimizeState }) => Promise<Proposal>;
  /** Typecheck and unit tests in the candidate checkout. Default: none. */
  validate?: (dir: string) => Promise<{ ok: boolean; output: string }>;
  /** Run the development split `trials` times in the candidate checkout. */
  evaluate: (dir: string, ctx: { tasks: string[]; trials: number; candidate: string }) => Promise<Metrics>;
  onProgress?: (message: string) => void;
  now?: () => string;
};

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function globRe(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${esc}$`);
}

/**
 * Does `text` name the task `id`? A distinctive id (a digit, a double underscore,
 * or 12+ characters) matches as a whole token. A plain-word id ("grep", "react")
 * matches only when quoted, so ordinary code and prose are not flagged.
 */
export function mentionsTask(text: string, id: string): boolean {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const distinctive = /\d|__/.test(id) || id.length >= 12;
  return distinctive ? new RegExp(`(?<![\\w-])${esc}(?![\\w-])`).test(text) : new RegExp(`["'\`]${esc}["'\`]`).test(text);
}
const mentions = mentionsTask;

/** What the proposer sees of the history: the frontier lineage, then ideas that were not promoted (they may work stacked on a later frontier). */
export function historyDigest(state: OptimizeState, w: Weights = DEFAULT_WEIGHTS): string {
  const line = (c: Candidate) =>
    `- ${c.id} [${c.status}]${c.metrics ? ` score ${objective(c.metrics, w)} (pass ${(c.metrics.pass_rate * 100).toFixed(1)}%, ${Math.round(c.metrics.tokens_per_task / 1000)}k tokens, ${Math.round(c.metrics.wall_s_per_task)}s per task)` : ""}${c.proposal ? `: ${c.proposal.hypothesis}` : ""}${c.reason ? ` — ${c.reason}` : ""}`;
  const lineage = state.candidates.filter((c) => c.status === "baseline" || c.status === "promoted");
  const others = state.candidates.filter((c) => c.status === "rejected" || c.status === "invalid");
  return [`Frontier: ${state.frontier}`, "", "Lineage (each inherits the ones above):", ...lineage.map(line), "", "Not promoted (rejected ideas can be retried on top of a later frontier; invalid ones broke a rule):", ...(others.length ? others.map(line) : ["- none"])].join("\n");
}

/** Optimizer metrics from a lift results file's harnessed condition. */
export function metricsFromLift(results: { analysis: { conditions: Record<string, Record<string, Record<string, unknown>>> }; tasks?: unknown[] }, trials: number): Metrics {
  const cell = Object.values(results.analysis.conditions)[0]?.["harnessed"];
  if (!cell) throw new Error("lift results have no harnessed condition");
  return { pass_rate: Number(cell["resolve_rate"] ?? 0), tokens_per_task: Number(cell["mean_tokens"] ?? 0), wall_s_per_task: Number(cell["mean_wall_s"] ?? 0), tasks: results.tasks?.length ?? 0, trials, per_task: {} };
}

export async function runOptimize(opts: OptimizeOptions): Promise<OptimizeState> {
  const { repo } = opts;
  const weights = opts.weights ?? DEFAULT_WEIGHTS;
  const minDelta = opts.minDelta ?? 1;
  const say = opts.onProgress ?? (() => {});
  const now = opts.now ?? (() => new Date().toISOString());
  const dir = join(repo, ".harness", "optimize");
  const stateFile = join(dir, "loop_state.json");
  mkdirSync(join(dir, "wt"), { recursive: true });
  const save = (s: OptimizeState) => {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(s, null, 2) + "\n");
    renameSync(`${stateFile}.tmp`, stateFile);
  };
  const checkout = (id: string, from: string): { wt: string; branch: string } => {
    const wt = join(dir, "wt", id);
    const branch = `hk-opt/${id}`;
    rmSync(wt, { recursive: true, force: true });
    try {
      git(repo, "worktree", "prune");
    } catch {
      /* nothing to prune */
    }
    git(repo, "worktree", "add", "-q", "-B", branch, wt, from);
    return { wt, branch };
  };
  const drop = (wt: string) => {
    try {
      git(repo, "worktree", "remove", "--force", wt);
    } catch {
      rmSync(wt, { recursive: true, force: true });
    }
  };

  let state: OptimizeState;
  if (existsSync(stateFile)) state = JSON.parse(readFileSync(stateFile, "utf8")) as OptimizeState;
  else {
    const id = "000-baseline";
    const { wt, branch } = checkout(id, "HEAD");
    say(`evaluating the baseline on ${opts.dev.length} dev tasks x ${opts.trials} trials`);
    let metrics: Metrics;
    try {
      metrics = await opts.evaluate(wt, { tasks: opts.dev, trials: opts.trials, candidate: id });
    } finally {
      drop(wt);
    }
    state = { schema: "harnesskit-evals/optimize/0.1", iteration: 0, frontier: id, candidates: [{ id, iteration: 0, parent: null, branch, status: "baseline", metrics, at: now() }] };
    save(state);
  }

  while (state.iteration < opts.iterations) {
    const iteration = state.iteration + 1;
    const frontier = state.candidates.find((c) => c.id === state.frontier)!;
    const id = `${String(iteration).padStart(3, "0")}`;
    const { wt, branch } = checkout(id, frontier.branch);
    const cand: Candidate = { id, iteration, parent: frontier.id, branch, status: "invalid", at: now() };
    const finish = (status: Candidate["status"], reason?: string) => {
      cand.status = status;
      if (reason) cand.reason = reason;
      state.candidates.push(cand);
      state.iteration = iteration;
      if (status === "promoted") state.frontier = id;
      save(state);
      say(`${id}: ${status}${reason ? ` (${reason})` : ""}`);
    };
    try {
      cand.proposal = await opts.propose({ dir: wt, iteration, digest: historyDigest(state, weights), state });
      // What actually changed, from git: never the proposer's own account.
      git(wt, "add", "-A");
      const files = git(wt, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
      cand.files = files;
      if (files.length === 0) {
        finish("invalid", "no change was made");
        continue;
      }
      const allowed = opts.allowed.map(globRe);
      const outside = files.filter((f) => !allowed.some((re) => re.test(f)));
      if (outside.length) {
        finish("invalid", `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} outside the allowed paths (${opts.allowed.join(", ")})`);
        continue;
      }
      const diff = git(wt, "diff", "--cached", "-U0");
      const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n") + "\n" + JSON.stringify(cand.proposal);
      const leaked = opts.holdout.find((t) => mentions(added, t));
      if (leaked) {
        finish("invalid", `the change mentions held-out task ${leaked}: the held-out split must never be read or named`);
        continue;
      }
      const hinted = opts.dev.find((t) => mentions(diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n"), t));
      if (hinted) {
        finish("invalid", `the change is task-specific (it names development task ${hinted}); a mechanism must help on tasks it has not seen`);
        continue;
      }
      if (opts.validate) {
        const v = await opts.validate(wt);
        if (!v.ok) {
          finish("invalid", `validation failed: ${v.output.slice(-600)}`);
          continue;
        }
      }
      git(wt, "-c", "user.email=optimize@harnesskit", "-c", "user.name=harnesskit-optimize", "commit", "-q", "-m", `optimize ${id}: ${cand.proposal.hypothesis.slice(0, 200)}`);
      say(`${id}: evaluating (${cand.proposal.hypothesis.slice(0, 100)})`);
      cand.metrics = await opts.evaluate(wt, { tasks: opts.dev, trials: opts.trials, candidate: id });
      // Like with like: the incumbent's score is recomputed from its raw metrics under today's weights.
      const mine = objective(cand.metrics, weights);
      const theirs = objective(frontier.metrics!, weights);
      const delta = Math.round((mine - theirs) * 1000) / 1000;
      if (delta >= minDelta) finish("promoted", `+${delta} points over ${frontier.id} (${theirs} → ${mine})`);
      else finish("rejected", `${delta >= 0 ? "+" : ""}${delta} points vs ${frontier.id} (${theirs} → ${mine}): below the ${minDelta}-point margin`);
    } catch (e) {
      finish("invalid", `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 800));
    } finally {
      drop(wt);
    }
  }
  return state;
}
