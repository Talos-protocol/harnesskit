import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter } from "../../core/types.ts";
import { Crash, UnknownOutcome } from "../../durable/context.ts";
import { isTestPath, repoMap } from "../../kernel/library/index.ts";

/** Files that running a task's tests generates; never part of a task's change. */
const GENERATED_FILES = ["**/__pycache__/**", "**/*.pyc", ".pytest_cache/**", "**/.pytest_cache/**", ".mypy_cache/**", ".ruff_cache/**"];
import { ADAPTIVE_ASSIST } from "../../runtime/loop.ts";
import { defineHarness, DONE, HarnessSession, PhaseFailed, runEmbedded, type Gate, type Models, type Next, type Profile, type SessionContext } from "../../kernel/index.ts";
import {
  executePlan,
  globsOverlap as ownsOverlap,
  PlanFailed,
  validatePlan,
  type NodeBudget,
  type NodeRunResult,
  type NodeState,
  type Plan,
  type PlanContext,
  type PlanEvent,
  type PlanNode,
  type PlanProblem,
  type PlanState,
  type StepCatalog,
} from "../../orchestrate/index.ts";
import { LocalSandbox, type Sandbox } from "../../sandbox/sandbox.ts";
import { tail } from "../../tools/code.ts";
import { changedFiles, scopeViolations } from "../../verify/index.ts";
import type { MemoryMode } from "../../memory/index.ts";
import { runCodingAgent } from "../coding/index.ts";
import { RECIPE_MEMORY_MODE } from "../platform.ts";

/** Path globs moved to the kernel library; re-exported for existing imports. */
export { globMatch, globsOverlap } from "../../kernel/index.ts";

/**
 * H.04 Multi-Agent Orchestration as a kernel recipe on `orchestrate`
 * (design docs 05-harnesses/multi-agent.md, 15 §8.3 and 16 §3.7):
 *
 *   setup: integration worktree (code)
 *   decompose (gates dag.valid, dag.acceptance-red)
 *     → tasks (code: executePlan over the unfinished task subgraph)
 *     ⇄ supervise.<task>.<attempt> (retry / drop = a replan of the unfinished subgraph)
 *     → accept (code, acceptance.global)
 *
 * The task DAG is an orchestrate plan: one `task` node per task, its
 * dependencies as typed inputs (`"<dep>.merged"`) and its area as `owns`, so
 * `validatePlan` checks references, cycles and ownership (tasks that may run
 * concurrently must own disjoint paths). Each `tasks` entry runs the
 * unfinished subgraph with `executePlan` on the session's journal: one
 * `orchestrate.unit` activity per task attempt, up to `concurrency` at once.
 * A unit is a Coding Agent in its own worktree (its own kernel session and
 * journal), the result re-derived from git (E17), then a serialized merge
 * into the integration branch behind the task's acceptance command and the
 * global one. When a unit fails, running siblings finish and merge, the
 * executor stops, and each failure goes to a `supervise` entry; its decision
 * (retry with a sharper objective, or drop the task and its dependents)
 * becomes the next revision of the unfinished subgraph, validated again.
 *
 * The case file holds the plan and its node states (`plan`, `plan_state`):
 * `renderPlan(...planOf(case))` draws the run after the fact (and live from
 * case.json while a `tasks` entry runs).
 */

export const HARNESS_VERSION = "0.5.0";

/** Units in flight when the input names no concurrency. Tasks that may overlap in time own disjoint paths. */
export const DEFAULT_CONCURRENCY = 2;

export type Task = {
  id: string;
  title: string;
  objective: string;
  depends_on: string[];
  acceptance_command: string;
  /** Path globs the task may change (the node's `owns`). */
  area: string[];
  do_not_modify: string[];
  mechanical: boolean;
  /** Per-attempt limits (orchestrate node budget): `deadlineMs` and `maxCostUsd` are enforced by the executor. */
  budget?: NodeBudget;
};

export type MultiConfig = {
  repo: string;
  goal: string;
  models: Models;
  adapter: ModelAdapter;
  /** Adapter for task agents; worker-tier models only get `mechanical` tasks. */
  taskAdapter?: ModelAdapter;
  workerAdapter?: ModelAdapter;
  taskProfile?: Profile;
  /** See MultiStrategy. Default "pipeline". */
  strategy?: MultiStrategy;
  runId?: string;
  maxAttempts?: number;
  /** Task attempts in flight at once (default 2). */
  concurrency?: number;
  crashAfterAppends?: number;
  /**
   * Default `RECIPE_MEMORY_MODE` (frozen: reads committed memory, writes none).
   * Task agents read their worktree's memory frozen whatever this is (a live
   * one would write proposals into the task's tree), or none when this is "off".
   */
  memoryMode?: MemoryMode;
};

/**
 * The recipe's input: pure data, stored with the run. Models are data, so
 * they are here (and in the manifest). Resources: `adapter`, and optionally
 * `taskAdapter` and `workerAdapter` (see `taskRoute`).
 */
export type MultiInput = { goal: string; models: Models; maxAttempts?: number; taskProfile?: Profile; concurrency?: number; strategy?: MultiStrategy };

/**
 * `"pipeline"` (default): the supervisor decomposes from the goal alone; task agents run the coding pipeline.
 * `"adaptive"`: the supervisor also sees a repository map and plans one task when the goal is one coherent
 * change; task agents run the coding recipe's adaptive strategy (one solve conversation, outcome-checked).
 */
export type MultiStrategy = "pipeline" | "adaptive";

type TaskResult = {
  outcome: string;
  reason?: string;
  files: string[];
  violations: string[];
  acceptance_exit: number;
  branch: string;
  attempt: number;
  /** Which model tier wrote this attempt, and the exact model id it requested. */
  tier: "main" | "worker";
  model: string;
};

/** What one task attempt (one orchestrate unit) reports: the re-derived result and, when it got that far, the merge. */
type TaskReport = { result: TaskResult; merge?: { exit_code: number; output: string } };

export type MultiCase = {
  goal: string;
  tasks?: Task[];
  global_acceptance?: string;
  /** The task DAG as an orchestrate plan; with `plan_state`, `renderPlan` draws the run (see `planOf`). */
  plan?: Plan;
  /** Every task node's latest state: done (merged), failed, skipped (dropped), running or pending; `generation` is the attempt - 1. */
  plan_state?: PlanState;
  runs?: { task: string; attempt: number; result: TaskResult }[];
  merged?: string[];
  dropped?: { task: string; reason: string }[];
  supervisor_log?: { task: string; action: string; reason: string }[];
  final?: { acceptance_exit: number; integration_branch: string };
};

export type MultiOutcome = { outcome: "success" | "failed" | "crashed" | "suspended"; reason?: string; runId: string; runDir: string; case: MultiCase; integrationBranch?: string };

/** The decompose submission. */
type Dag = { tasks: Task[]; global_acceptance: string; assumptions: string[] };
type Supervision = { action: "retry" | "drop"; reason: string; revised_objective: string };
type Failure = { task: string; attempt: number; problem: string };

/** In-memory recipe state. Never persisted: replay rebuilds it (doc 15 §5). */
export type MultiState = {
  dag?: Dag;
  /** A supervisor revision left no valid plan: go to acceptance with what was merged. */
  planExhausted?: boolean;
  /** Adaptive: the repository map for the supervisor, built once in setup (journaled). */
  repoMap?: string;
  byId: Map<string, Task>;
  /** The current attempt and objective of each task. */
  attempt: Record<string, number>;
  objective: Record<string, string>;
  /** One per `tasks` entry: the id of the subgraph plan it runs is `<runId>.r<revision>`. */
  revision: number;
  /** Supervisor decisions applied (the plan state's `replans`). */
  replans: number;
  /** Failed attempts waiting for the supervisor, in failure order. */
  failures: Failure[];
  /** The whole task plan and each node's latest state (the case file's `plan`, `plan_state`). */
  plan?: Plan;
  nodes: Record<string, NodeState>;
  runs: NonNullable<MultiCase["runs"]>;
  merged: string[];
  dropped: NonNullable<MultiCase["dropped"]>;
  log: NonNullable<MultiCase["supervisor_log"]>;
  /** True once the accept phase ran (teardown reports merged/dropped from then on). */
  reachedAccept: boolean;
};

type S = SessionContext<MultiInput, MultiCase, MultiState>;
type RouteConfig = Pick<MultiConfig, "models" | "adapter" | "taskAdapter" | "workerAdapter" | "memoryMode"> & { taskStrategy?: "adaptive" };

const strArr = { type: "array", items: { type: "string" } };

/** The run id used when none is given: re-running the same goal resumes it. */
export function defaultRunId(cfg: Pick<MultiConfig, "goal">): string {
  return `multi-${hash(cfg.goal).slice(0, 10)}`;
}

const integrationBranch = (s: S) => `hk/${s.runId}/integration`;
const worktreeRoot = (s: S) => `.harness/worktrees/${s.runId}`;
const maxAttempts = (s: S) => s.input.maxAttempts ?? 2;
const routeConfig = (s: S): RouteConfig => {
  const taskAdapter = s.resource<ModelAdapter | undefined>("taskAdapter");
  const workerAdapter = s.resource<ModelAdapter | undefined>("workerAdapter");
  return {
    models: s.input.models,
    adapter: s.resource<ModelAdapter>("adapter"),
    ...(taskAdapter ? { taskAdapter } : {}),
    ...(workerAdapter ? { workerAdapter } : {}),
    memoryMode: s.memory.mode === "off" ? "off" : "frozen",
  };
};

/** A journaled git/shell command in the parent repository. */
function git(s: S, name: string, command: string) {
  return s.step(
    name,
    { command },
    async () => {
      const r = await s.sandbox.exec(command);
      return { exit_code: r.exit_code, output: s.redact(tail(r.stdout + r.stderr, 2000)) };
    },
    { effect: "sandbox" },
  );
}

/** The session's journal as an orchestrate context: each unit completion is one `s.step` activity. */
const planContext = (s: S): PlanContext => ({ runId: s.runId, replaying: true, activity: (name, input, fn, opts) => s.step(name, input, fn, opts) });

/** Why acceptance failed, as the run's failure reason. */
const acceptFailure = (st: MultiState) => (st.dropped.length ? `dropped: ${st.dropped.map((d) => `${d.task} (${d.reason})`).join("; ")}` : "global acceptance failed");

/* ---------------------------------- gates ---------------------------------- */

/** `dag.valid`: the DAG as an orchestrate plan passes `validatePlan`; every problem comes back in one message. */
const dagValid: Gate<MultiInput, MultiCase, MultiState, Dag> = {
  id: "dag.valid",
  async check(_s, dag) {
    const problems = [...dagProblems(dag.tasks), ...(typeof dag.global_acceptance === "string" && dag.global_acceptance.trim() ? [] : ["global_acceptance is empty; give one shell command that proves the goal on the integration branch"])];
    if (problems.length === 0) return { pass: true, evidence: { tasks: dag.tasks.length } };
    return { pass: false, feedback: `${listProblems(problems)}\nFix every problem, then call submit_dag again.`, evidence: { problems } };
  },
};

/** `dag.acceptance-red`: each task's acceptance command fails on the integration branch before any work (else it cannot tell done from not done). */
const acceptanceRed: Gate<MultiInput, MultiCase, MultiState, Dag> = {
  id: "dag.acceptance-red",
  async check(s, dag) {
    const dir = `${worktreeRoot(s)}/integration`;
    const exits = await s.step(
      "gate.acceptance_red",
      { commands: dag.tasks.map((t) => [t.id, t.acceptance_command]), attempt: s.attempt },
      async () => {
        const out: Record<string, number> = {};
        for (const t of dag.tasks) out[t.id] = (await s.sandbox.exec(`cd '${dir}' && ${t.acceptance_command}`, { timeoutMs: 300_000 })).exit_code;
        return out;
      },
      { effect: "sandbox" },
    );
    const green = dag.tasks.filter((t) => exits[t.id] === 0);
    if (green.length === 0) return { pass: true, evidence: { exit_codes: exits } };
    return {
      pass: false,
      feedback: `These acceptance commands already pass on the integration branch, so they cannot tell done from not done:\n${green.map((t) => `- task ${t.id}: \`${t.acceptance_command}\``).join("\n")}\nPoint each at the task's new behaviour (e.g. a test file the task adds), then call submit_dag again.`,
      evidence: { exit_codes: exits, green: green.map((t) => t.id) },
    };
  },
};

/* --------------------------------- recipe ---------------------------------- */

export const multiHarness = defineHarness<MultiInput, MultiCase, MultiState>({
  name: "multi-agent",
  version: HARNESS_VERSION,
  defaultProfile: "standard",
  runId: (input) => defaultRunId(input),
  case: (input) => ({ goal: input.goal }),
  state: () => ({ byId: new Map(), attempt: {}, objective: {}, revision: 0, replans: 0, failures: [], nodes: {}, runs: [], merged: [], dropped: [], log: [], reachedAccept: false }),
  manifest: (s) => ({ goal_hash: hash(s.input.goal) }),

  // Platform (doc 16 §4): skills/multi/* drive decompose and supervise. Both see a goal or a failure summary,
  // not source files, so a small budget; each task agent is a coding run with its own context.
  skills: { harness: "multi" },
  loop: (input) => (input.strategy === "adaptive" ? ADAPTIVE_ASSIST : undefined),
  modelNotes: (input) => input.strategy === "adaptive",
  memory: {},
  context: { budgetTokens: 60_000 },

  async setup(s) {
    const wt = worktreeRoot(s);
    await git(s, "setup.integration", `grep -qx '.harness/' .git/info/exclude 2>/dev/null || echo '.harness/' >> .git/info/exclude; [ -d '${wt}/integration' ] || git worktree add -q -B '${integrationBranch(s)}' '${wt}/integration' HEAD`);
    if (s.input.strategy === "adaptive") s.state.repoMap = await s.step("setup.repo_map", null, () => repoMap(s.sandbox.resolve("."), 4000), { effect: "pure" });
  },

  start: "decompose",

  phases: {
    // P0 Decompose into vertical slices (E16) with acceptance criteria (E5); the DAG is validated as an orchestrate plan before it is accepted.
    decompose: {
      instructions: `You are the supervisor of a multi-agent coding harness. Decompose the goal into a small DAG of VERTICAL slices: each task is independently verifiable, touches at most 2-3 files, and has a shell acceptance_command that FAILS on today's code and passes only when the task is done. Give each task the path globs it may change (area) and paths it must not touch (do_not_modify); tasks with no dependency path between them may run at the same time, so their areas must be disjoint. Mark purely mechanical tasks. Optionally give a task a budget (maxSteps, maxCostUsd, deadlineMs per attempt). Prefer fewer, well-bounded tasks. Record assumptions. Call submit_dag once; if it is rejected, every problem is listed: fix them all and submit again.`,
      // Adaptive: give the supervisor a map (files and top-level symbols), so areas and acceptance commands name real paths.
      brief: (s) =>
        s.input.strategy === "adaptive"
          ? `Goal:\n${s.input.goal}\n\nRepository map:\n${s.state.repoMap || "(empty repository)"}\n\nIf the goal is one coherent change (one or two files), plan ONE task: splitting it only adds merges. Split when parts can be built and verified independently.`
          : `Goal:\n${s.input.goal}`,
      submit: {
        name: "submit_dag",
        description: "Submit the task DAG.",
        schema: {
          properties: {
            tasks: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  objective: { type: "string" },
                  depends_on: strArr,
                  acceptance_command: { type: "string" },
                  area: strArr,
                  do_not_modify: strArr,
                  mechanical: { type: "boolean" },
                  budget: { type: "object", properties: { maxSteps: { type: "integer" }, maxCostUsd: { type: "number" }, deadlineMs: { type: "number" } } },
                },
                required: ["id", "title", "objective", "depends_on", "acceptance_command", "area", "do_not_modify", "mechanical"],
              },
            },
            global_acceptance: { type: "string" },
            assumptions: strArr,
          },
          required: ["tasks", "global_acceptance", "assumptions"],
        },
      },
      gates: [dagValid, acceptanceRed],
      budgets: { maxSteps: 4, maxAttempts: 3 },
      exhausted: () => "the task DAG was still rejected after 3 attempts",
      accept(s, dag: Dag) {
        const st = s.state;
        st.dag = dag;
        st.byId = new Map(dag.tasks.map((t) => [t.id, t]));
        for (const t of dag.tasks) {
          st.attempt[t.id] = 1;
          st.objective[t.id] = t.objective;
        }
        st.plan = taskPlan(dag.tasks, { id: s.runId, goal: s.input.goal }).plan;
        st.nodes = Object.fromEntries(st.plan.nodes.map((n) => [n.id, { status: "pending", costUsd: 0, generation: 0 } satisfies NodeState]));
        s.case.set("tasks", dag.tasks);
        s.case.set("global_acceptance", dag.global_acceptance);
        s.case.set("plan", st.plan);
        s.case.set("plan_state", planState(st));
      },
      next: () => "tasks",
    },

    // Run the unfinished subgraph: delegate, re-derive from git, merge behind gates; failures go to the supervisor and come back here.
    tasks: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const finished = [...st.merged, ...st.dropped.map((d) => d.task)];
        const sub = taskPlan(st.dag!.tasks, { id: `${s.runId}.r${++st.revision}`, goal: s.input.goal, done: finished });
        if (sub.plan.nodes.length === 0) return "accept";
        const lock = mutex();
        const completions: { nodeId: string; ok: boolean; error?: string }[] = [];
        const live = (e: PlanEvent) => {
          // In memory and case.json only (not journaled): a live view for `harnesskit` viewers. The journaled state is set below.
          if (e.type === "node.started") st.nodes[e.nodeId] = { ...st.nodes[e.nodeId]!, status: "running" };
          else if (e.type === "node.completed" || e.type === "node.failed") completions.push({ nodeId: e.nodeId, ok: e.type === "node.completed", ...(e.type === "node.failed" ? { error: e.error } : {}) });
          else return;
          const kase = s.case.data as MultiCase;
          kase.plan_state = planState(st);
          s.case.flush();
        };
        let state: PlanState;
        try {
          state = (
            await executePlan(sub.plan, {
              ctx: planContext(s),
              catalog: sub.catalog,
              concurrency: s.input.concurrency ?? DEFAULT_CONCURRENCY,
              runNode: (node, _inputs, signal) => runUnit(s, node, signal, lock),
              onEvent: live,
            })
          ).state;
        } catch (err) {
          if (!(err instanceof PlanFailed)) throw err;
          if (err.code !== "node_failed") throw new PhaseFailed("tasks", err.message);
          state = err.state;
        }
        record(s, state, completions);
        return st.failures.length ? superviseEntry(s) : "accept";
      },
    },

    // Supervisor: retry (sharper objective) or drop; never marks anything done (only gates do). Its decision revises the unfinished subgraph.
    supervise: {
      instructions: "You supervise task agents. A task attempt failed its checks. Decide: retry (with a sharper objective that addresses the failure) or drop (with the reason; tasks that depend on it are dropped too). You cannot mark a task done; only its acceptance checks can.",
      submit: {
        name: "submit_supervision",
        description: "Submit the decision.",
        schema: { properties: { action: { enum: ["retry", "drop"] }, reason: { type: "string" }, revised_objective: { type: "string" } }, required: ["action", "reason", "revised_objective"] },
      },
      budgets: { maxSteps: 3 },
      accept(s, d: Supervision) {
        const st = s.state;
        const f = st.failures.shift()!;
        st.log.push({ task: f.task, action: d.action, reason: d.reason });
        s.case.set("supervisor_log", [...st.log]);
        replan(s, f, d);
        if (st.failures.length === 0) {
          // The revised plan: finished nodes stay as history, the unfinished subgraph is checked again.
          const live = st.dag!.tasks.filter((t) => !st.dropped.some((x) => x.task === t.id));
          const { plan, catalog } = taskPlan(live, { id: s.runId, goal: s.input.goal });
          const problems = validatePlan(plan, catalog, { finished: st.merged });
          // A revision that leaves no valid plan (e.g. the terminal task was dropped) does not end the run: what
          // was merged goes to acceptance, which reports what is missing (doc 22: never withhold a result).
          s.verdict("plan.revised", problems.length === 0, problems.length ? { problems: problems.map((p) => p.message) } : {});
          if (problems.length) st.planExhausted = true;
        }
        s.case.set("dropped", [...st.dropped]);
        s.case.set("plan_state", planState(st));
      },
      next: (s) => (s.state.failures.length ? superviseEntry(s) : s.state.planExhausted ? "accept" : "tasks"),
    },

    // P5 Accept on the integrated branch.
    accept: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const final = await git(s, "accept", `cd '${worktreeRoot(s)}/integration' && ${st.dag!.global_acceptance}`);
        s.verdict("acceptance.global", final.exit_code === 0, { exit_code: final.exit_code });
        s.case.set("final", { acceptance_exit: final.exit_code, integration_branch: integrationBranch(s) });
        st.reachedAccept = true;
        if (final.exit_code === 0 && st.dropped.length === 0) return DONE;
        throw new PhaseFailed("accept", acceptFailure(st));
      },
    },
  },

  teardown(s) {
    if (s.state.reachedAccept) return { merged: [...s.state.merged], dropped: s.state.dropped.map((d) => d.task) };
  },
});

/** The supervise entry for the oldest unsupervised failure. */
function superviseEntry(s: S): Next {
  const f = s.state.failures[0]!;
  const task = s.state.byId.get(f.task)!;
  return {
    to: "supervise",
    label: `supervise.${f.task}.${f.attempt}`,
    brief: `Task: ${JSON.stringify(task)}\nAttempt ${f.attempt} of ${maxAttempts(s)}.\nFailure: ${f.problem}\nAgent's own claims are not evidence; the failure above was derived by code from the repository.`,
  };
}

/**
 * The supervisor's decision as a replan of the unfinished subgraph: retry
 * puts the task back as a pending node of the next generation with the
 * revised objective; drop (or a last attempt) removes it and, transitively,
 * every unfinished task that depends on it.
 */
function replan(s: S, f: Failure, d: Supervision): void {
  const st = s.state;
  st.replans++;
  if (d.action === "drop" || f.attempt >= maxAttempts(s)) {
    st.dropped.push({ task: f.task, reason: d.action === "drop" ? d.reason : `failed after ${maxAttempts(s)} attempts: ${f.problem}` });
    for (let changed = true; changed; ) {
      changed = false;
      for (const t of st.dag!.tasks) {
        if (st.merged.includes(t.id) || st.dropped.some((x) => x.task === t.id)) continue;
        const gone = t.depends_on.find((dep) => st.dropped.some((x) => x.task === dep));
        if (!gone) continue;
        st.dropped.push({ task: t.id, reason: `dependency ${gone} was dropped` });
        st.nodes[t.id] = { ...st.nodes[t.id]!, status: "skipped", error: `dependency ${gone} was dropped` };
        changed = true;
      }
    }
    return;
  }
  st.attempt[f.task] = f.attempt + 1;
  st.objective[f.task] = d.revised_objective;
  const prev = st.nodes[f.task]!;
  st.nodes[f.task] = { status: "pending", costUsd: prev.costUsd, generation: f.attempt };
}

/**
 * Journal what a `tasks` entry did, in completion order: delegation events,
 * the run records, the `task.scope`, `task.acceptance` and `merge` verdicts,
 * merges and failures; then the plan state.
 */
function record(s: S, state: PlanState, completions: { nodeId: string; ok: boolean; error?: string }[]): void {
  const st = s.state;
  for (const c of completions) {
    const task = st.byId.get(c.nodeId)!;
    const attempt = st.attempt[task.id]!;
    const ns = state.nodes[c.nodeId]!;
    const failure = c.ok ? undefined : readFailure(c.error ?? ns.error ?? "unit failed");
    const report = c.ok ? (ns.outputs!["report"] as TaskReport) : failure!.report;
    const route = taskRoute(routeConfig(s), task);
    s.event("agent.delegated", { task: task.id, attempt, tier: route.tier, model: route.models.main });
    const result: TaskResult = report?.result ?? { outcome: "error", reason: failure!.problem, files: [], violations: [], acceptance_exit: -1, branch: taskBranch(s.runId, task.id, attempt), attempt, tier: route.tier, model: route.models.main };
    s.event("agent.returned", { task: task.id, attempt, tier: result.tier, model: result.model, outcome: result.outcome, violations: result.violations, acceptance_exit: result.acceptance_exit });
    st.runs.push({ task: task.id, attempt, result });
    if (report) {
      s.verdict("task.scope", result.violations.length === 0, { task: task.id, attempt, files: result.files, violations: result.violations }, "worker");
      s.verdict("task.acceptance", result.acceptance_exit === 0, { task: task.id, attempt, exit_code: result.acceptance_exit }, "worker");
    }
    if (report?.merge) s.verdict("merge", report.merge.exit_code === 0, { task: task.id, exit_code: report.merge.exit_code }, "merge");
    const prev = st.nodes[task.id]!;
    st.nodes[task.id] = {
      status: c.ok ? "done" : "failed",
      ...(failure ? { error: failure.problem } : {}),
      costUsd: prev.costUsd + ns.costUsd,
      ...(ns.durationMs !== undefined ? { durationMs: ns.durationMs } : {}),
      ...(ns.startedAtMs !== undefined ? { startedAtMs: ns.startedAtMs } : {}),
      generation: attempt - 1,
    };
    if (c.ok) st.merged.push(task.id);
    else st.failures.push({ task: task.id, attempt, problem: failure!.problem });
  }
  // Nodes the executor skipped after a failure are still to do.
  for (const [id, ns] of Object.entries(state.nodes)) if (ns.status === "skipped" || ns.status === "pending") st.nodes[id] = { ...st.nodes[id]!, status: "pending" };
  s.case.set("runs", [...st.runs]);
  s.case.set("merged", [...st.merged]);
  s.case.set("plan_state", planState(st));
}

/** The plan state the case file records: every task node, in plan order. */
function planState(st: MultiState): PlanState {
  const nodes: Record<string, NodeState> = {};
  for (const n of st.plan?.nodes ?? []) nodes[n.id] = { ...st.nodes[n.id]! };
  const costUsd = Object.values(nodes).reduce((sum, n) => sum + n.costUsd, 0);
  return { planId: st.plan?.id ?? "", nodes, replans: st.replans, badReplans: 0, costUsd };
}

/* --------------------------- the task plan (DAG) --------------------------- */

const stepId = (taskId: string) => `multi.task.${taskId}`;

/**
 * The task DAG as an orchestrate plan and its step catalog: one `task` node
 * per task, each dependency a typed input (`<dep>: "<dep>.merged"`), the area
 * as `owns`, mechanical tasks in the worker role, the task budget as the
 * node budget, and every task nothing depends on a terminal. Tasks in `done`
 * (merged or dropped) are left out, and so are references to them: this is
 * the unfinished subgraph a `tasks` entry runs.
 */
export function taskPlan(tasks: readonly Task[], meta: { id: string; goal: string; done?: Iterable<string> }): { plan: Plan; catalog: StepCatalog } {
  const done = new Set(meta.done ?? []);
  const live = tasks.filter((t) => !done.has(t.id));
  const catalog: StepCatalog = {};
  const nodes: PlanNode[] = live.map((t) => {
    const deps = [...new Set(t.depends_on)].filter((d) => !done.has(d));
    catalog[stepId(t.id)] = { inputs: deps, outputs: ["merged", "report"], description: t.title };
    return {
      id: t.id,
      kind: "task",
      step: stepId(t.id),
      inputs: Object.fromEntries(deps.map((d) => [d, `${d}.merged`])),
      owns: [...t.area],
      role: t.mechanical ? "worker" : "main",
      ...(t.budget ? { budget: { ...t.budget } } : {}),
    };
  });
  const consumed = new Set(live.flatMap((t) => t.depends_on));
  return { plan: { id: meta.id, goal: meta.goal, nodes, terminals: live.filter((t) => !consumed.has(t.id)).map((t) => t.id) }, catalog };
}

/**
 * The run's plan view from its case file: the task plan, every node's latest
 * state and the catalog, for `renderPlan(plan, state, { catalog })`,
 * `planToJson` or `planToMermaid`. Undefined before the DAG is accepted.
 */
export function planOf(kase: MultiCase): { plan: Plan; state: PlanState; catalog: StepCatalog } | undefined {
  if (!kase.plan || !kase.tasks) return undefined;
  const { catalog } = taskPlan(kase.tasks, { id: kase.plan.id, goal: kase.plan.goal });
  const state = kase.plan_state ?? { planId: kase.plan.id, nodes: Object.fromEntries(kase.plan.nodes.map((n) => [n.id, { status: "pending" as const, costUsd: 0, generation: 0 }])), replans: 0, badReplans: 0, costUsd: 0 };
  return { plan: kase.plan, state, catalog };
}

/* --------------------------------- one unit -------------------------------- */

/** Serializes the integration worktree: forking a task worktree from it, and merge + gates + revert. */
function mutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>) => {
    const run = last.then(fn, fn);
    last = run.catch(() => undefined);
    return run;
  };
}

const REPORT_MARK = "\n[hk-task-report] ";

/** A failed unit: the problem for people and the supervisor, the report for the journal (a unit failure records only its error). */
function taskFailure(problem: string, report: TaskReport): Error {
  return new Error(`${problem}${REPORT_MARK}${JSON.stringify(report)}`);
}

function readFailure(error: string): { problem: string; report?: TaskReport } {
  const at = error.indexOf(REPORT_MARK);
  if (at < 0) return { problem: error };
  return { problem: error.slice(0, at), report: JSON.parse(error.slice(at + REPORT_MARK.length)) as TaskReport };
}

/** One task attempt: the Coding Agent in its worktree, the result re-derived from git, then the merge behind the task and global gates. */
async function runUnit(s: S, node: PlanNode, signal: AbortSignal, lock: ReturnType<typeof mutex>): Promise<NodeRunResult> {
  const st = s.state;
  const task = st.byId.get(node.id)!;
  const attempt = st.attempt[task.id]!;
  const wt = worktreeRoot(s);
  const result = await runTask({ ...routeConfig(s), ...(s.input.strategy === "adaptive" ? { taskStrategy: "adaptive" as const } : {}) }, s.input.taskProfile, s.sandbox, s.runId, task, st.objective[task.id]!, attempt, integrationBranch(s), wt, lock);
  const report: TaskReport = { result };
  const problem =
    result.outcome !== "success"
      ? `agent ${result.outcome}: ${result.reason ?? ""}`
      : result.violations.length
        ? `scope violations: ${result.violations.join("; ")}`
        : result.acceptance_exit !== 0
          ? `acceptance command failed (exit ${result.acceptance_exit})`
          : null;
  if (problem) throw taskFailure(problem, report);
  const merge = await lock(async () => {
    if (signal.aborted) return null; // past its deadline or the plan stopped: never merge late
    const r = await s.sandbox.exec(`cd '${wt}/integration' && (git merge --no-ff -q -m 'merge: ${task.id} ${task.title.replace(/'/g, "")}' '${result.branch}' || (git merge --abort; exit 9)) && ${task.acceptance_command} && ${st.dag!.global_acceptance}`);
    if (r.exit_code !== 0 && r.exit_code !== 9) await s.sandbox.exec(`cd '${wt}/integration' && git reset -q --hard HEAD~1`);
    return { exit_code: r.exit_code, output: s.redact(tail(r.stdout + r.stderr, 2000)) };
  });
  if (!merge) throw signal.reason instanceof Error ? signal.reason : new Error(`task ${task.id} was stopped before its merge`);
  report.merge = merge;
  if (merge.exit_code === 9) throw taskFailure("merge conflict with the integration branch", report);
  if (merge.exit_code !== 0) throw taskFailure(`gates failed on the integration branch:\n${merge.output}`, report);
  return { outputs: { merged: true, report } };
}

const taskBranch = (runId: string, taskId: string, attempt: number) => `hk/${runId}/${taskId}-a${attempt}`;

/** One task attempt: worktree from the integration branch, Coding Agent, then code re-derives the result. */
async function runTask(cfg: RouteConfig, taskProfile: Profile | undefined, sb: Sandbox, runId: string, task: Task, objective: string, attempt: number, integration: string, wtRoot: string, lock: ReturnType<typeof mutex>): Promise<TaskResult> {
  const branch = taskBranch(runId, task.id, attempt);
  const dir = `${wtRoot}/${task.id}-a${attempt}`;
  await lock(async () => {
    if (sb.exists(dir)) return;
    const r = await sb.exec(`git worktree add -q -B '${branch}' '${dir}' '${integration}'`);
    if (r.exit_code !== 0) throw new Error(`worktree add failed: ${r.stderr}`);
  });
  const worktree = sb.resolve(dir);
  const route = taskRoute(cfg, task);
  const child = await runCodingAgent({
    repo: worktree,
    task: `[task:${task.id} attempt:${attempt}] ${objective}\n\nAcceptance: \`${task.acceptance_command}\` must pass.\nYou may only change: ${task.area.join(", ")}.\nDo not modify: ${task.do_not_modify.join(", ") || "(nothing listed)"}.`,
    models: route.models,
    adapter: route.adapter,
    ...(route.reviewerAdapter ? { reviewerAdapter: route.reviewerAdapter } : {}),
    profile: taskProfile ?? "standard",
    ...(cfg.taskStrategy ? { strategy: cfg.taskStrategy } : {}),
    runId: `${runId}.${task.id}.a${attempt}`,
    commit: true,
    ...(cfg.memoryMode ? { memoryMode: cfg.memoryMode } : {}),
  });
  // E17: never trust the agent's account; derive files and acceptance from git.
  // The fork point, not the integration tip: siblings may have merged since.
  const base = (await sb.exec(`git merge-base '${branch}' '${integration}'`)).stdout.trim();
  const wsb = new LocalSandbox(worktree);
  // Generated caches are not the task's work; tests the worker added for its own change are (the coding
  // harness asks for them), as long as they are new files and not on the do-not-modify list.
  const files = await changedFiles(wsb, base, { committed: true, ignore: GENERATED_FILES });
  const added = new Set((await wsb.exec(`git diff --name-only --diff-filter=A '${base}..HEAD'`)).stdout.split("\n").filter(Boolean));
  const violations = scopeViolations(
    files.filter((f) => !(added.has(f) && isTestPath(f))),
    task.area,
    task.do_not_modify,
    { outside: "is outside the task area" },
  ).concat(scopeViolations(files.filter((f) => added.has(f) && isTestPath(f)), ["**"], task.do_not_modify, { outside: "is outside the task area" }));
  const acceptance = child.outcome === "success" ? await wsb.exec(task.acceptance_command) : { exit_code: -1, stdout: "", stderr: "" };
  return { outcome: child.outcome, ...(child.reason ? { reason: child.reason } : {}), files, violations, acceptance_exit: acceptance.exit_code, branch, attempt, tier: route.tier, model: route.models.main };
}

/**
 * Run Multi-Agent Orchestration with HarnessKit's own model loop: the
 * embedded driver over a session of `multiHarness`. Re-running with the same
 * run id resumes.
 */
export async function runMultiAgent(cfg: MultiConfig): Promise<MultiOutcome> {
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const input: MultiInput = {
    goal: cfg.goal,
    models: cfg.models,
    ...(cfg.maxAttempts !== undefined ? { maxAttempts: cfg.maxAttempts } : {}),
    ...(cfg.taskProfile !== undefined ? { taskProfile: cfg.taskProfile } : {}),
    ...(cfg.concurrency !== undefined ? { concurrency: cfg.concurrency } : {}),
    ...(cfg.strategy !== undefined ? { strategy: cfg.strategy } : {}),
  };
  let session: HarnessSession<MultiInput, MultiCase, MultiState> | undefined;
  const result = (outcome: MultiOutcome["outcome"], reason?: string): MultiOutcome => {
    const kase = session?.status().case ?? multiHarness.spec.case(input, "standard");
    // A failed acceptance reports its own reason, as before the kernel (the journal's reason carries the phase prefix).
    const why = kase.final && reason?.startsWith("accept: ") ? reason.slice("accept: ".length) : reason;
    return { outcome, ...(why !== undefined ? { reason: why } : {}), runId, runDir, case: kase, ...(kase.final ? { integrationBranch: kase.final.integration_branch } : {}) };
  };
  try {
    session = await HarnessSession.open(multiHarness, {
      repo: cfg.repo,
      input,
      runId,
      runDir,
      driver: "embedded",
      manifest: { models: cfg.models },
      resources: { adapter: cfg.adapter, taskAdapter: cfg.taskAdapter, workerAdapter: cfg.workerAdapter },
      memoryMode: cfg.memoryMode ?? RECIPE_MEMORY_MODE,
      ...(cfg.crashAfterAppends !== undefined ? { crashAfterAppends: cfg.crashAfterAppends } : {}),
    });
    const end = await runEmbedded(session, { roles: { main: { model: cfg.models.main, adapter: cfg.adapter } } });
    if (end.state === "succeeded") return result("success");
    return result("failed", end.reason);
  } catch (err) {
    if (err instanceof Crash) return result("crashed");
    if (err instanceof UnknownOutcome) return result("suspended", err.message);
    throw err;
  }
}

/**
 * Model routing for one task (design doc §2, delegation by coupling): a task
 * marked `mechanical` runs on the worker tier when one is configured. The
 * child's main (author) model becomes `models.worker`; its reviewer stays on
 * the main tier (`models.reviewer ?? models.main`) through the main adapter,
 * so worker output is still reviewed by the stronger model.
 */
export function taskRoute(cfg: RouteConfig, task: Pick<Task, "mechanical">): { tier: "main" | "worker"; models: Models; adapter: ModelAdapter; reviewerAdapter?: ModelAdapter } {
  const mainAdapter = cfg.taskAdapter ?? cfg.adapter;
  if (!task.mechanical || (cfg.models.worker === undefined && cfg.workerAdapter === undefined)) return { tier: "main", models: cfg.models, adapter: mainAdapter };
  const worker = cfg.models.worker ?? cfg.models.main;
  return {
    tier: "worker",
    models: { ...cfg.models, main: worker, reviewer: cfg.models.reviewer ?? cfg.models.main },
    adapter: cfg.workerAdapter ?? mainAdapter,
    reviewerAdapter: mainAdapter,
  };
}

/* ------------------------------- validation -------------------------------- */

/** Task ids are plan node ids and end up in branch names, worktree paths and shell commands. */
const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const listProblems = (problems: string[]) => `the task DAG has ${problems.length} problem${problems.length > 1 ? "s" : ""}:\n- ${problems.join("\n- ")}`;

/**
 * Validate a planner's task DAG. Returns null when the plan may run, otherwise
 * every problem found, one per line, phrased as feedback for the planner.
 * Never throws: the input comes straight from a model's tool call.
 */
export function validateDag(tasks: unknown): string | null {
  const problems = dagProblems(tasks);
  return problems.length ? listProblems(problems) : null;
}

/**
 * All problems with a task DAG. Task fields are checked here; the graph
 * (references, cycles, ownership of tasks that may run concurrently, budgets)
 * by `validatePlan` over `taskPlan(tasks)`, its problems put in task words.
 */
export function dagProblems(tasks: unknown): string[] {
  if (!Array.isArray(tasks)) return ["`tasks` must be an array of task objects"];
  if (tasks.length === 0) return ["the plan has no tasks; submit at least one task"];
  const problems: string[] = [];
  const isStr = (v: unknown): v is string => typeof v === "string";
  const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
  const ok: Task[] = [];
  const seen = new Set<string>();
  tasks.forEach((raw: unknown, i) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      problems.push(`tasks[${i}] must be an object`);
      return;
    }
    const t = raw as Record<string, unknown>;
    const id = t["id"];
    const name = isStr(id) && id.trim() ? `task ${id}` : `tasks[${i}]`;
    const before = problems.length;
    if (!isStr(id) || !id.trim()) problems.push(`${name} has an empty or missing id`);
    else if (!TASK_ID.test(id)) problems.push(`${name}: id must be 1-64 letters, digits, '-' or '_', starting with a letter (ids are used in branch names and plan references)`);
    else if (seen.has(id)) problems.push(`duplicate task id ${id}; ids must be unique`);
    if (isStr(id)) seen.add(id);
    const title = t["title"];
    const objective = t["objective"];
    const acceptance = t["acceptance_command"];
    const area = t["area"];
    const budget = t["budget"];
    if (!isStr(title)) problems.push(`${name}: title must be a string`);
    if (!isStr(objective) || !objective.trim()) problems.push(`${name} has no objective`);
    if (!isStr(acceptance)) problems.push(`${name}: acceptance_command is missing or not a string`);
    else if (!acceptance.trim()) problems.push(`${name} has no acceptance_command; give a shell command that passes only when the task is done`);
    if (!isStrArr(t["depends_on"])) problems.push(`${name}: depends_on must be an array of task ids (use [] for none)`);
    if (!isStrArr(area)) problems.push(`${name}: area must be an array of path globs, got ${describe(area)}`);
    else if (area.length === 0) problems.push(`${name} has no area; list the path globs it may change`);
    else
      for (const g of area) {
        const p = pathProblem(g);
        if (p) problems.push(`${name}: area entry ${JSON.stringify(g)} ${p}`);
      }
    if (!isStrArr(t["do_not_modify"])) problems.push(`${name}: do_not_modify must be an array of path globs (use [] for none)`);
    if (typeof t["mechanical"] !== "boolean") problems.push(`${name}: mechanical must be true or false`);
    if (budget !== undefined && (budget === null || typeof budget !== "object" || Array.isArray(budget))) problems.push(`${name}: budget must be an object with maxSteps, maxCostUsd or deadlineMs`);
    if (problems.length === before) ok.push(t as Task);
  });
  // The graph is only meaningful once every task is well-formed.
  if (problems.length) return problems;
  const { plan, catalog } = taskPlan(ok, { id: "dag", goal: "" });
  return validatePlan(plan, catalog).flatMap((p) => inTaskWords(p, ok));
}

/** A `validatePlan` problem about the task plan, as the planner wrote it: tasks, depends_on, areas. */
function inTaskWords(p: PlanProblem, tasks: Task[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  switch (p.code) {
    case "missing_node": {
      const missing = p.related?.[0] ?? "";
      const near = tasks.find((x) => x.id.toLowerCase() === missing.toLowerCase());
      return [`task ${p.nodeId} depends on unknown task ${missing}${near ? ` (ids are case-sensitive; did you mean ${near.id}?)` : ""}`];
    }
    case "cycle": {
      // The path runs in data-flow order (dependency → dependent); planners write depends_on, so reverse it and start at the smallest id.
      const ring = [...(p.path ?? [])].reverse().slice(0, -1);
      const at = ring.indexOf([...ring].sort()[0]!);
      const path = [...ring.slice(at), ...ring.slice(0, at)];
      return [`dependency cycle: ${[...path, path[0]].join(" -> ")}; remove one of these depends_on edges`];
    }
    case "ownership_overlap": {
      const a = byId.get(p.nodeId!)!;
      const b = byId.get(p.related![0]!)!;
      const shared = a.area.flatMap((ga) => b.area.filter((gb) => ownsOverlap(ga, gb)).map((gb) => (ga === gb ? JSON.stringify(ga) : `${JSON.stringify(ga)} vs ${JSON.stringify(gb)}`)));
      return [
        `ownership conflict: tasks ${a.id} and ${b.id} have no dependency path between them but their areas overlap (${shared.join(", ")}), so their merges can conflict; make one depend on the other, merge them into one task, or give them disjoint areas`,
      ];
    }
    // Consequences of the problems above, or of how taskPlan declares terminals: not the planner's to fix separately.
    case "unreachable":
    case "dangling":
    case "no_terminal":
    case "multiple_terminals":
    case "terminal_has_consumers":
      return [];
    default:
      return [p.message.replace(/^node /, "task ")];
  }
}

function describe(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array with non-string entries";
  return `a ${typeof v}`;
}

function pathProblem(g: string): string | null {
  if (!g.trim()) return "is blank";
  if (g !== g.trim()) return "has leading or trailing whitespace";
  if (g.startsWith("/")) return "is absolute; use a path relative to the repository root";
  if (g.replace(/^\.\//, "").split("/").includes("..")) return "leaves the repository ('..')";
  return null;
}
