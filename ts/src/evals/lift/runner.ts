import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { harnessBinary } from "../../harness/transport.ts";
import { BENCHMARKS } from "../external/index.ts";
import { repoRel } from "../paths.ts";
import { gitInfo, specVersion } from "../provenance.ts";
import { sha256 } from "../util.ts";
import { CliAgent } from "./agents/cli.ts";
import { EngineAgent } from "./agents/engine.ts";
import { analyze, type Analysis } from "./analysis.ts";
import { assertUnchanged, ensureLock, EXPERIMENTS_DIR, loadExperiment, preregHash, PreregistrationError, readLock, type Lock } from "./preregistration.ts";
import { agentModels, NotBuiltError, type AgentRunner, type AgentSpec, type Benchmark, type BenchTask, type ConditionId, type Experiment, type Grade, type HarnessHint, type TrialRecord } from "./types.ts";

/**
 * The lift runner. For each task × agent × condition × model × trial: prepare a
 * fresh workspace, run the agent, extract the prediction, run the guarantee
 * checks and append a trial record. Then grade every prediction with the
 * benchmark's official grader and write the analysis. Re-running resumes:
 * recorded trials are skipped. The pre-registration lock is written just
 * before the first record and checked before every run and analysis.
 *
 *   evals/experiments/<id>.json                    the pre-registration
 *   evals/experiments/results/<id>/prereg.lock.json
 *   evals/experiments/results/<id>/trials.jsonl     one TrialRecord per run (trajectory paths inside)
 *   evals/experiments/results/<id>/grades.jsonl     official-grader verdicts, keyed by trial
 *   evals/experiments/results/<id>/results.json     provenance + analysis
 *   evals/experiments/results/<id>/workspaces/      task workspaces (gitignored)
 */

export const RESULTS_ROOT = join(EXPERIMENTS_DIR, "results");

export type LiftResults = {
  schema: "harnesskit-evals/lift-results/0.1";
  kind: "lift";
  experiment: string;
  title: string;
  file: string;
  prereg_sha256: string;
  lock: Lock | null;
  status: "registered" | "running" | "complete";
  provenance: LiftProvenance;
  tasks: string[];
  trials_file: string;
  grades_file: string;
  analysis: Analysis;
};

export type LiftProvenance = {
  git_sha: string | null;
  git_dirty: boolean | null;
  spec_version: string;
  harness: { engine: string | null };
  agents: Record<string, string | null>;
  models: string[];
  benchmark: { id: string; version: string; split: string };
  hardware: { platform: string; arch: string; cpu: string; cpus: number; mem_gb: number };
  node_version: string;
  docker_version: string | null;
  date: string;
  command: string;
};

export function selectTasks(all: BenchTask[], sel: Experiment["benchmark"]["task_selection"]): BenchTask[] {
  const pool = all.filter((t) => !(sel.exclude ?? []).includes(t.id));
  if (sel.method === "all") return pool;
  if (sel.method === "list") return (sel.ids ?? []).map((id) => pool.find((t) => t.id === id)).filter((t): t is BenchTask => !!t);
  const salt = sel.salt ?? "";
  return [...pool].sort((a, b) => (sha256(`${salt}:${a.id}`) < sha256(`${salt}:${b.id}`) ? -1 : 1)).slice(0, sel.n ?? pool.length);
}

/** The version of the harnesskit binary the agents use (null when it is not built). */
function harnesskitVersion(): string | null {
  try {
    const r = spawnSync(harnessBinary(), ["--version"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

export function makeAgent(spec: AgentSpec): AgentRunner {
  if (spec.kind === "embedded") throw new NotBuiltError(`${spec.id}: the TypeScript harness ("embedded" agents) was retired; use an "engine" agent (the Rust engine) or a CLI agent with host_engine "rust"`);
  if (spec.kind === "engine") {
    const e = spec.engine ?? {};
    return new EngineAgent({ id: spec.id, ...(e.harness ? { harness: e.harness } : {}), ...(e.advisor ? { advisor: e.advisor } : {}), ...(e.plan ? { plan: true } : {}), ...(e.review ? { review: true } : {}), ...(e.profile ? { profile: e.profile } : {}), ...(e.max_steps ? { maxSteps: e.max_steps } : {}) });
  }
  return new CliAgent({ id: spec.id, cli: spec.cli!, ...(spec.extra_args ? { extraArgs: spec.extra_args } : {}), ...(spec.mix ? { mix: spec.mix } : {}), ...(spec.host_engine ? { hostEngine: spec.host_engine } : {}) });
}

/** The harness the harnessed condition opens: the agent's own choice when it names one, else the benchmark's. */
export function harnessHint(spec: AgentSpec, bench: Pick<Benchmark, "harnessFor">, task: BenchTask): { harness?: HarnessHint } {
  if (spec.harness) return { harness: spec.harness };
  return bench.harnessFor ? { harness: bench.harnessFor(task) } : {};
}

const trialKey = (r: Pick<TrialRecord, "task" | "agent" | "condition" | "model" | "trial">) => `${r.task}|${r.agent}|${r.condition}|${r.model}|${r.trial}`;

function readJsonl<T>(p: string): T[] {
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : [];
}

export function loadRecords(dir: string): TrialRecord[] {
  const grades = new Map(readJsonl<{ key: string; grade: Grade }>(join(dir, "grades.jsonl")).map((g) => [g.key, g.grade]));
  return readJsonl<TrialRecord>(join(dir, "trials.jsonl")).map((r) => ({ ...r, grade: grades.get(trialKey(r)) ?? r.grade }));
}

function dockerVersion(): string | null {
  const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

export async function liftProvenance(e: Experiment, bench: Pick<Benchmark, "id" | "version">, agents: AgentRunner[], command: string): Promise<LiftProvenance> {
  const git = gitInfo();
  const versions: Record<string, string | null> = {};
  for (const a of agents) versions[a.id] = await a.version().catch(() => null);
  return {
    git_sha: git.sha,
    git_dirty: git.dirty,
    spec_version: specVersion(),
    harness: { engine: harnesskitVersion() },
    agents: versions,
    models: e.models,
    benchmark: { id: bench.id, version: bench.version, split: e.benchmark.split },
    hardware: { platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? "unknown", cpus: cpus().length, mem_gb: Math.round(totalmem() / 2 ** 30) },
    node_version: process.version,
    docker_version: dockerVersion(),
    date: new Date().toISOString(),
    command,
  };
}

export type LiftRunOptions = {
  file: string;
  resultsRoot?: string;
  /** Run only the cells that can run (skipping NotBuilt ones) instead of refusing. */
  allowPartial?: boolean;
  /** Stop after this many new trials (smoke runs). The analysis then says INCOMPLETE. */
  limit?: number;
  /**
   * Run only the tasks whose position in the selected list is `index` modulo `count`
   * (0-based), into this results root. Shards of one experiment run in parallel, each
   * with its own root; `mergeShards` joins them. A shard alone reports INCOMPLETE.
   */
  shard?: { index: number; count: number };
  timeoutMs?: number;
  keepWorkspaces?: boolean;
  benchmark?: Benchmark;
  agentFactory?: (spec: AgentSpec) => AgentRunner;
  onProgress?: (msg: string) => void;
};

type Cell = { agent: AgentSpec; runner: AgentRunner; condition: ConditionId; model: string };

export async function runExperiment(opts: LiftRunOptions): Promise<LiftResults> {
  const file = resolve(opts.file);
  const e = loadExperiment(file);
  const root = opts.resultsRoot ?? RESULTS_ROOT;
  assertUnchanged(e, file, root);
  const bench = opts.benchmark ?? BENCHMARKS[e.benchmark.id]?.();
  if (!bench) throw new NotBuiltError(`no adapter for benchmark ${e.benchmark.id}`);
  const say = opts.onProgress ?? (() => {});

  // Pre-flight every cell before any trial runs.
  const cells: Cell[] = [];
  const blocked: string[] = [];
  for (const spec of e.agents) {
    const runner = (opts.agentFactory ?? makeAgent)(spec);
    for (const model of agentModels(e, spec))
      for (const condition of spec.conditions) {
        if (e.run_conditions && !e.run_conditions.includes(condition)) continue;
        try {
          await runner.check(condition, model);
          cells.push({ agent: spec, runner, condition, model });
        } catch (err) {
          if (!(err instanceof NotBuiltError)) throw err;
          blocked.push(`${spec.id}/${condition}@${model}: ${err.message}`);
        }
      }
  }
  if (blocked.length && !opts.allowPartial) throw new NotBuiltError(`cannot run every pre-registered cell:\n  - ${blocked.join("\n  - ")}\n(--allow-partial runs the rest; the analysis will be marked INCOMPLETE)`);
  for (const b of blocked) say(`skipping ${b}`);

  const tasks = selectTasks(await bench.tasks(), e.benchmark.task_selection);
  if (tasks.length !== e.sample_size.tasks) throw new Error(`task selection gave ${tasks.length} tasks; the pre-registration says ${e.sample_size.tasks}`);
  const dir = join(root, e.id);
  mkdirSync(dir, { recursive: true });
  const trialsFile = join(dir, "trials.jsonl");
  const prior = loadRecords(dir);
  const done = new Set(prior.map(trialKey));
  let started = 0;
  // Registered budget: stop (and say so) once known spend reaches the cap; unknown costs do not count.
  let spent = prior.reduce((a, r) => a + (r.run.usage.cost_usd ?? 0), 0);
  const t0 = Date.now();
  const capUsd = e.budget?.max_cost_usd;
  const capMs = e.budget?.max_wall_hours !== undefined ? e.budget.max_wall_hours * 3600_000 : undefined;

  const mine = opts.shard ? tasks.filter((_, i) => i % opts.shard!.count === opts.shard!.index) : tasks;
  outer: for (const task of mine)
    for (const cell of cells)
      for (let trial = 1; trial <= e.trials; trial++) {
        const rec0 = { task: task.id, agent: cell.agent.id, condition: cell.condition, model: cell.model, trial };
        if (done.has(trialKey(rec0))) continue;
        if (opts.limit !== undefined && started >= opts.limit) break outer;
        if (capUsd !== undefined && spent >= capUsd) {
          say(`budget cap reached ($${spent.toFixed(2)} ≥ $${capUsd}); stopping as registered`);
          break outer;
        }
        if (capMs !== undefined && Date.now() - t0 >= capMs) {
          say(`wall-time cap reached (${e.budget!.max_wall_hours} h); stopping as registered`);
          break outer;
        }
        started++;
        const seed = e.seeds[trial - 1]!;
        const runDir = join(dir, "workspaces", task.id.replace(/[^\w.-]+/g, "_"), `${cell.agent.id}-${cell.condition.replace(":", "_")}-${cell.model.replace(/[^\w.-]+/g, "_")}-t${trial}`);
        rmSync(runDir, { recursive: true, force: true });
        mkdirSync(runDir, { recursive: true });
        say(`${task.id} · ${cell.agent.id}/${cell.condition} · ${cell.model} · trial ${trial}`);
        const ws = await bench.prepare(task, runDir);
        const run = await cell.runner.run({ task, workspace: ws, condition: cell.condition, model: cell.model, seed, runDir: join(runDir, "agent"), timeoutMs: opts.timeoutMs ?? 60 * 60 * 1000, ...harnessHint(cell.agent, bench, task) });
        if (run.error && PROVIDER_REFUSAL.test(run.error)) {
          // The provider refused the call (quota, rate limit): an infrastructure failure, not a result.
          say(`model provider refused (${run.error.slice(0, 160)}); trial not recorded, stopping. Resume later with the same command.`);
          if (!opts.keepWorkspaces) rmSync(runDir, { recursive: true, force: true });
          break outer;
        }
        const prediction = await bench.collect(task, ws, run.final_text).catch(() => null);
        const violations = bench.guarantees?.(task, ws, prediction, run.final_text) ?? [];
        // Keep the trajectories next to the run (durable journals in <ws>/.harness, benchmark
        // tool logs in <ws>/.bcp), then drop the checkout.
        const journals = join(runDir, "journals");
        const wsRel = repoRel(ws);
        const kept: string[] = [];
        for (const d of [".harness", ".bcp"]) {
          if (!existsSync(join(ws, d))) continue;
          cpSync(join(ws, d), join(journals, d), { recursive: true });
          kept.push(repoRel(join(journals, d)));
        }
        const trajectory = [...run.trajectory.map((t) => (t.startsWith(`${wsRel}/`) ? repoRel(join(journals, t.slice(wsRel.length + 1))) : t)), ...kept.filter((k) => k.endsWith(".bcp"))];
        const record: TrialRecord = { schema: "harnesskit-evals/lift-trial/0.1", experiment: e.id, prereg_sha256: preregHash(e), ...rec0, seed, started_at: new Date().toISOString(), run: { ...run, trajectory, prediction }, grade: null, violations };
        ensureLock(e, file, root);
        assertUnchanged(e, file, root);
        appendFileSync(trialsFile, JSON.stringify(record) + "\n");
        spent += run.usage.cost_usd ?? 0;
        if (!opts.keepWorkspaces) rmSync(ws, { recursive: true, force: true });
      }

  await gradePending(e, bench, dir, say);
  return writeResults(e, file, bench, cells.map((c) => c.runner), root, `node ts/src/evals/cli.ts lift run ${repoRel(file)}`);
}

/** Errors that mean the model provider refused service (quota, rate limit, billing), not that the agent failed. */
/** Errors that mean the provider or the plan refused the call (not a result): the trial is not recorded and the run stops. */
export const PROVIDER_REFUSAL = /HTTP 429|quota|rate.?limit|insufficient.?(credit|balance|funds)|billing|usage.?limit|limit (reached|exceeded)|purchase more credits/i;

/**
 * Join the trials and grades of shard results roots into one results root, then
 * grade anything ungraded and analyze. Idempotent: a trial already merged is not
 * added twice, so shards can be merged while some are still resuming.
 */
export async function mergeShards(opts: { file: string; shardRoots: string[]; resultsRoot?: string; benchmark?: Benchmark; agentFactory?: (spec: AgentSpec) => AgentRunner; onProgress?: (msg: string) => void }): Promise<LiftResults> {
  const file = resolve(opts.file);
  const e = loadExperiment(file);
  const root = opts.resultsRoot ?? RESULTS_ROOT;
  assertUnchanged(e, file, root);
  const bench = opts.benchmark ?? BENCHMARKS[e.benchmark.id]?.();
  if (!bench) throw new NotBuiltError(`no adapter for benchmark ${e.benchmark.id}`);
  const dir = join(root, e.id);
  mkdirSync(dir, { recursive: true });
  const have = new Set(readJsonl<TrialRecord>(join(dir, "trials.jsonl")).map(trialKey));
  const graded = new Set(readJsonl<{ key: string }>(join(dir, "grades.jsonl")).map((g) => g.key));
  for (const sr of opts.shardRoots) {
    const sd = join(sr, e.id);
    for (const r of readJsonl<TrialRecord>(join(sd, "trials.jsonl"))) {
      if (r.prereg_sha256 !== preregHash(e)) throw new PreregistrationError(`${sd}: a trial was recorded under a different pre-registration`);
      if (have.has(trialKey(r))) continue;
      have.add(trialKey(r));
      appendFileSync(join(dir, "trials.jsonl"), JSON.stringify(r) + "\n");
    }
    for (const g of readJsonl<{ key: string; grade: Grade }>(join(sd, "grades.jsonl"))) {
      if (graded.has(g.key)) continue;
      graded.add(g.key);
      appendFileSync(join(dir, "grades.jsonl"), JSON.stringify(g) + "\n");
    }
  }
  if (have.size > 0) ensureLock(e, file, root);
  await gradePending(e, bench, dir, opts.onProgress ?? (() => {}));
  const agents = e.agents.map((spec) => (opts.agentFactory ?? makeAgent)(spec));
  return writeResults(e, file, bench, agents, root, `node ts/src/evals/cli.ts lift merge ${repoRel(file)}`);
}

/** Grade every recorded-but-ungraded prediction with the official grader, one batch per (agent, condition, model, trial). */
export async function gradePending(e: Experiment, bench: Benchmark, dir: string, say: (m: string) => void = () => {}): Promise<number> {
  const recs = loadRecords(dir).filter((r) => !r.grade);
  const groups = new Map<string, TrialRecord[]>();
  for (const r of recs) {
    const k = `${r.agent}|${r.condition}|${r.model}|${r.trial}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  let n = 0;
  for (const [k, rs] of groups) {
    const preds = rs.map((r) => r.run.prediction).filter((p): p is NonNullable<typeof p> => !!p);
    const runId = `${e.id}-${k.replace(/[|:]/g, "-")}`;
    say(`grading ${rs.length} trials (${k}) with the official grader …`);
    const grades = preds.length ? await bench.grade(preds, { runId, outDir: join(dir, "grading", runId.replace(/[^\w.-]+/g, "_")) }) : [];
    const byTask = new Map(grades.map((g) => [g.task, g]));
    for (const r of rs) {
      const grade: Grade = byTask.get(r.task) ?? { task: r.task, pass: false, status: r.run.prediction ? "missing from grader report" : "no prediction" };
      appendFileSync(join(dir, "grades.jsonl"), JSON.stringify({ key: trialKey(r), grade }) + "\n");
      n++;
    }
  }
  return n;
}

export async function writeResults(e: Experiment, file: string, bench: Pick<Benchmark, "id" | "version">, agents: AgentRunner[], root: string, command: string): Promise<LiftResults> {
  const dir = join(root, e.id);
  const records = loadRecords(dir);
  const tasks = [...new Set(records.map((r) => r.task))].sort();
  const analysis = analyze(e, records, e.sample_size.tasks);
  const results: LiftResults = {
    schema: "harnesskit-evals/lift-results/0.1",
    kind: "lift",
    experiment: e.id,
    title: e.title,
    file: repoRel(file),
    prereg_sha256: preregHash(e),
    lock: readLock(e, root),
    status: records.length === 0 ? "registered" : analysis.complete ? "complete" : "running",
    provenance: await liftProvenance(e, bench, agents, command),
    tasks,
    trials_file: repoRel(join(dir, "trials.jsonl")),
    grades_file: repoRel(join(dir, "grades.jsonl")),
    analysis,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "results.json"), JSON.stringify(results, null, 2) + "\n");
  return results;
}

/** Re-analyse recorded trials without running anything (checks the lock first). */
export async function analyzeExperiment(path: string, root = RESULTS_ROOT): Promise<LiftResults> {
  const file = resolve(path);
  const e = loadExperiment(file);
  assertUnchanged(e, file, root);
  const bench = { id: e.benchmark.id, version: e.benchmark.version };
  const agents = e.agents.map(makeAgent);
  return writeResults(e, file, bench, agents, root, `node ts/src/evals/cli.ts lift analyze ${repoRel(file)}`);
}

/** Status of every pre-registered experiment, for latest.json. */
export function experimentStatus(file: string, root = RESULTS_ROOT): { experiment: string; title: string; file: string; prereg_sha256: string; locked: boolean; status: string; results: string | null; summary: Record<string, unknown> | null } {
  const e = loadExperiment(file);
  const res = join(root, e.id, "results.json");
  const lock = readLock(e, root);
  if (!existsSync(res)) return { experiment: e.id, title: e.title, file: repoRel(file), prereg_sha256: preregHash(e), locked: !!lock, status: lock ? "running" : "registered (not run)", results: null, summary: null };
  const r = JSON.parse(readFileSync(res, "utf8")) as LiftResults;
  return {
    experiment: e.id,
    title: e.title,
    file: repoRel(file),
    prereg_sha256: preregHash(e),
    locked: !!lock,
    status: r.status,
    results: repoRel(res),
    summary: { hypotheses: r.analysis.hypotheses, comparisons: r.analysis.comparisons.map((c) => ({ agent: c.agent, model: c.model, a: c.a, b: c.b, tasks_paired: c.tasks_paired, delta: c.resolve_rate_delta.mean, ci: c.resolve_rate_delta.ci, mcnemar_p: c.mcnemar.p_value })), arm_comparisons: (r.analysis.arm_comparisons ?? []).map((c) => ({ hypothesis: c.hypothesis, a: c.a, b: c.b, tasks_paired: c.tasks_paired, delta: c.resolve_rate_delta.mean, ci: c.resolve_rate_delta.ci, mcnemar_p: c.mcnemar.p_value, cost_ratio: c.overhead.cost_ratio })), notes: r.analysis.notes },
  };
}
