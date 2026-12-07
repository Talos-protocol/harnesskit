import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter } from "../../core/types.ts";
import { Crash, UnknownOutcome } from "../../durable/context.ts";
import { defineHarness, DONE, globsOverlap, HarnessSession, PhaseFailed, runEmbedded, type Models, type Profile, type SessionContext } from "../../kernel/index.ts";
import { LocalSandbox, type Sandbox } from "../../sandbox/sandbox.ts";
import { tail } from "../../tools/code.ts";
import { changedFiles, scopeViolations } from "../../verify/index.ts";
import { runCodingAgent } from "../coding/index.ts";

/** Path globs moved to the kernel library; re-exported for existing imports. */
export { globMatch, globsOverlap } from "../../kernel/index.ts";

/**
 * H.04 Multi-Agent Orchestration as a kernel recipe (design docs
 * 05-harnesses/multi-agent.md and 15 §8.3), v0:
 *
 *   setup: integration worktree (code)
 *   decompose (DAG, validateDag) → tasks (code: per task and attempt, a Coding
 *   Agent in its own worktree, the result re-derived from git (E17), the merge
 *   queue with gates) ⇄ supervise.<task>.<attempt> (retry / drop) → accept (code)
 *
 * v0 executes tasks one at a time in dependency order (the "standard"
 * profile); parallel execution with area leases is the elite profile. Each
 * task agent is its own kernel session with its own journal, run inside the
 * parent's `agent.task.<id>.<n>` step.
 */

export const HARNESS_VERSION = "0.3.0";

export type Task = {
  id: string;
  title: string;
  objective: string;
  depends_on: string[];
  acceptance_command: string;
  /** Path globs the task may change. */
  area: string[];
  do_not_modify: string[];
  mechanical: boolean;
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
  runId?: string;
  maxAttempts?: number;
  crashAfterAppends?: number;
};

/**
 * The recipe's input: pure data, stored with the run. Models are data, so
 * they are here (and in the manifest). Resources: `adapter`, and optionally
 * `taskAdapter` and `workerAdapter` (see `taskRoute`).
 */
export type MultiInput = { goal: string; models: Models; maxAttempts?: number; taskProfile?: Profile };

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

export type MultiCase = {
  goal: string;
  tasks?: Task[];
  global_acceptance?: string;
  runs?: { task: string; attempt: number; result: TaskResult }[];
  merged?: string[];
  dropped?: { task: string; reason: string }[];
  supervisor_log?: { task: string; action: string; reason: string }[];
  final?: { acceptance_exit: number; integration_branch: string };
};

export type MultiOutcome = { outcome: "success" | "failed" | "crashed" | "suspended"; reason?: string; runId: string; runDir: string; case: MultiCase; integrationBranch?: string };

type Plan = { tasks: Task[]; global_acceptance: string; assumptions: string[] };
type Supervision = { action: "retry" | "drop"; reason: string; revised_objective: string };

/** In-memory recipe state. Never persisted: replay rebuilds it (doc 15 §5). The task loop's position lives here. */
export type MultiState = {
  plan?: Plan;
  order: Task[];
  /** Index of the current task in `order`. */
  ti: number;
  attempt: number;
  /** The current task's objective; undefined until the task starts. */
  objective?: string;
  /** Why the current attempt failed (for the supervisor). */
  problem: string;
  runs: NonNullable<MultiCase["runs"]>;
  merged: string[];
  dropped: NonNullable<MultiCase["dropped"]>;
  log: NonNullable<MultiCase["supervisor_log"]>;
  /** True once the accept phase ran (teardown reports merged/dropped from then on). */
  reachedAccept: boolean;
};

type S = SessionContext<MultiInput, MultiCase, MultiState>;
type RouteConfig = Pick<MultiConfig, "models" | "adapter" | "taskAdapter" | "workerAdapter">;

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
  return { models: s.input.models, adapter: s.resource<ModelAdapter>("adapter"), ...(taskAdapter ? { taskAdapter } : {}), ...(workerAdapter ? { workerAdapter } : {}) };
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

/** Why acceptance failed, as the run's failure reason. */
const acceptFailure = (st: MultiState) => (st.dropped.length ? `dropped: ${st.dropped.map((d) => `${d.task} (${d.reason})`).join("; ")}` : "global acceptance failed");

export const multiHarness = defineHarness<MultiInput, MultiCase, MultiState>({
  name: "multi-agent",
  version: HARNESS_VERSION,
  defaultProfile: "standard",
  runId: (input) => defaultRunId(input),
  case: (input) => ({ goal: input.goal }),
  state: () => ({ order: [], ti: 0, attempt: 1, problem: "", runs: [], merged: [], dropped: [], log: [], reachedAccept: false }),
  manifest: (s) => ({ goal_hash: hash(s.input.goal) }),

  async setup(s) {
    const wt = worktreeRoot(s);
    await git(s, "setup.integration", `grep -qx '.harness/' .git/info/exclude 2>/dev/null || echo '.harness/' >> .git/info/exclude; [ -d '${wt}/integration' ] || git worktree add -q -B '${integrationBranch(s)}' '${wt}/integration' HEAD`);
  },

  start: "decompose",

  phases: {
    // P0 Decompose into vertical slices (E16) with acceptance criteria (E5); the DAG is validated before it is accepted.
    decompose: {
      instructions: `You are the supervisor of a multi-agent coding harness. Decompose the goal into a small DAG of VERTICAL slices: each task is independently verifiable, touches at most 2-3 files, and has a shell acceptance_command that passes only when it is done. Give each task the path globs it may change (area) and paths it must not touch (do_not_modify). Mark purely mechanical tasks. Prefer fewer, well-bounded tasks. Record assumptions. Call submit_dag once.`,
      brief: (s) => `Goal:\n${s.input.goal}`,
      submit: {
        name: "submit_dag",
        description: "Submit the task DAG.",
        schema: {
          properties: {
            tasks: {
              type: "array",
              items: {
                type: "object",
                properties: { id: { type: "string" }, title: { type: "string" }, objective: { type: "string" }, depends_on: strArr, acceptance_command: { type: "string" }, area: strArr, do_not_modify: strArr, mechanical: { type: "boolean" } },
                required: ["id", "title", "objective", "depends_on", "acceptance_command", "area", "do_not_modify", "mechanical"],
              },
            },
            global_acceptance: { type: "string" },
            assumptions: strArr,
          },
          required: ["tasks", "global_acceptance", "assumptions"],
        },
        validate: (p: { tasks: Task[] }) => validateDag(p.tasks),
      },
      budgets: { maxSteps: 4 },
      accept(s, plan: Plan) {
        s.state.plan = plan;
        s.state.order = topoOrder(plan.tasks);
        s.case.set("tasks", plan.tasks);
        s.case.set("global_acceptance", plan.global_acceptance);
      },
      next: () => "tasks",
    },

    // The task loop: delegate, re-derive from git, merge behind gates; a failure goes to the supervisor and comes back here.
    tasks: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const plan = st.plan!;
        const wt = worktreeRoot(s);
        while (st.ti < st.order.length) {
          const task = st.order[st.ti]!;
          if (st.objective === undefined) {
            const blockedBy = task.depends_on.find((d) => st.dropped.some((x) => x.task === d));
            if (blockedBy) {
              st.dropped.push({ task: task.id, reason: `dependency ${blockedBy} was dropped` });
              s.case.set("dropped", [...st.dropped]);
              st.ti++;
              continue;
            }
            st.objective = task.objective;
            st.attempt = 1;
          }
          const attempt = st.attempt;
          const objective = st.objective;
          const route = taskRoute(routeConfig(s), task);
          s.event("agent.delegated", { task: task.id, attempt, tier: route.tier, model: route.models.main });
          const result = await s.step(
            `agent.task.${task.id}.${attempt}`,
            { task, objective, attempt },
            async () => runTask(routeConfig(s), s.input.taskProfile, s.sandbox, s.runId, task, objective, attempt, integrationBranch(s), wt),
            { effect: "sandbox" },
          );
          s.event("agent.returned", { task: task.id, attempt, tier: result.tier, model: result.model, outcome: result.outcome, violations: result.violations, acceptance_exit: result.acceptance_exit });
          st.runs.push({ task: task.id, attempt, result });
          s.case.set("runs", [...st.runs]);

          let problem =
            result.outcome !== "success"
              ? `agent ${result.outcome}: ${result.reason ?? ""}`
              : result.violations.length
                ? `scope violations: ${result.violations.join("; ")}`
                : result.acceptance_exit !== 0
                  ? `acceptance command failed (exit ${result.acceptance_exit})`
                  : null;
          if (!problem) {
            const m = await git(s, `merge.${task.id}.${attempt}`, `cd '${wt}/integration' && (git merge --no-ff -q -m 'merge: ${task.id} ${task.title.replace(/'/g, "")}' '${result.branch}' || (git merge --abort; exit 9)) && ${task.acceptance_command} && ${plan.global_acceptance}`);
            s.verdict("merge", m.exit_code === 0, { task: task.id, exit_code: m.exit_code }, "merge");
            if (m.exit_code === 0) {
              st.merged.push(task.id);
              s.case.set("merged", [...st.merged]);
              st.ti++;
              st.objective = undefined;
              continue;
            }
            problem = m.exit_code === 9 ? "merge conflict with the integration branch" : `gates failed on the integration branch:\n${m.output}`;
            if (m.exit_code !== 9) await git(s, `merge.revert.${task.id}.${attempt}`, `cd '${wt}/integration' && git reset -q --hard HEAD~1`);
          }
          // Supervisor: decides retry or drop; never marks anything done (only gates do).
          st.problem = problem;
          return {
            to: "supervise",
            label: `supervise.${task.id}.${attempt}`,
            brief: `Task: ${JSON.stringify(task)}\nAttempt ${attempt} of ${maxAttempts(s)}.\nFailure: ${problem}\nAgent's own claims are not evidence; the failure above was derived by code from the repository.`,
          };
        }
        return "accept";
      },
    },

    supervise: {
      instructions: "You supervise task agents. A task attempt failed its checks. Decide: retry (with a sharper objective that addresses the failure) or drop (with the reason). You cannot mark a task done; only its acceptance checks can.",
      submit: {
        name: "submit_supervision",
        description: "Submit the decision.",
        schema: { properties: { action: { enum: ["retry", "drop"] }, reason: { type: "string" }, revised_objective: { type: "string" } }, required: ["action", "reason", "revised_objective"] },
      },
      budgets: { maxSteps: 3 },
      accept(s, d: Supervision) {
        const st = s.state;
        const task = st.order[st.ti]!;
        st.log.push({ task: task.id, action: d.action, reason: d.reason });
        s.case.set("supervisor_log", [...st.log]);
        if (d.action === "drop" || st.attempt === maxAttempts(s)) {
          st.dropped.push({ task: task.id, reason: d.action === "drop" ? d.reason : `failed after ${maxAttempts(s)} attempts: ${st.problem}` });
          s.case.set("dropped", [...st.dropped]);
          st.ti++;
          st.objective = undefined;
        } else {
          st.objective = d.revised_objective;
          st.attempt++;
        }
      },
      next: () => "tasks",
    },

    // P5 Accept on the integrated branch.
    accept: {
      kind: "code",
      async run(s) {
        const st = s.state;
        const final = await git(s, "accept", `cd '${worktreeRoot(s)}/integration' && ${st.plan!.global_acceptance}`);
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

/** One task attempt: fresh worktree from the integration branch, Coding Agent, then code re-derives the result. */
async function runTask(cfg: RouteConfig, taskProfile: Profile | undefined, sb: Sandbox, runId: string, task: Task, objective: string, attempt: number, integration: string, wtRoot: string): Promise<TaskResult> {
  const branch = `hk/${runId}/${task.id}-a${attempt}`;
  const dir = `${wtRoot}/${task.id}-a${attempt}`;
  const base = (await sb.exec(`git rev-parse '${integration}'`)).stdout.trim();
  if (!sb.exists(dir)) {
    const r = await sb.exec(`git worktree add -q -B '${branch}' '${dir}' '${integration}'`);
    if (r.exit_code !== 0) throw new Error(`worktree add failed: ${r.stderr}`);
  }
  const worktree = sb.resolve(dir);
  const route = taskRoute(cfg, task);
  const child = await runCodingAgent({
    repo: worktree,
    task: `[task:${task.id} attempt:${attempt}] ${objective}\n\nAcceptance: \`${task.acceptance_command}\` must pass.\nYou may only change: ${task.area.join(", ")}.\nDo not modify: ${task.do_not_modify.join(", ") || "(nothing listed)"}.`,
    models: route.models,
    adapter: route.adapter,
    ...(route.reviewerAdapter ? { reviewerAdapter: route.reviewerAdapter } : {}),
    profile: taskProfile ?? "standard",
    runId: `${runId}.${task.id}.a${attempt}`,
    commit: true,
  });
  // E17: never trust the agent's account; derive files and acceptance from git.
  const wsb = new LocalSandbox(worktree);
  const files = await changedFiles(wsb, base, { committed: true, ignore: [] });
  const violations = scopeViolations(files, task.area, task.do_not_modify, { outside: "is outside the task area" });
  const acceptance = child.outcome === "success" ? await wsb.exec(task.acceptance_command) : { exit_code: -1, stdout: "", stderr: "" };
  return { outcome: child.outcome, ...(child.reason ? { reason: child.reason } : {}), files, violations, acceptance_exit: acceptance.exit_code, branch, attempt, tier: route.tier, model: route.models.main };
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

/** Task ids end up in branch names, worktree paths and shell commands. */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Validate a planner's task DAG. Returns null when the plan may run, otherwise
 * every problem found, one per line, phrased as feedback for the planner.
 * Never throws: the input comes straight from a model's tool call.
 */
export function validateDag(tasks: unknown): string | null {
  const problems = dagProblems(tasks);
  return problems.length ? `the task DAG has ${problems.length} problem${problems.length > 1 ? "s" : ""}:\n- ${problems.join("\n- ")}` : null;
}

/** All problems with a plan: malformed fields, references, cycles and ownership conflicts. */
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
    else if (!TASK_ID.test(id)) problems.push(`${name}: id must be 1-64 letters, digits, '-' or '_', starting with a letter or digit (ids are used in branch names)`);
    else if (seen.has(id)) problems.push(`duplicate task id ${id}; ids must be unique`);
    if (isStr(id)) seen.add(id);
    const title = t["title"];
    const objective = t["objective"];
    const acceptance = t["acceptance_command"];
    const area = t["area"];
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
    if (problems.length === before) ok.push(t as Task);
  });
  // References, cycles and ownership are only meaningful once every task is well-formed.
  if (problems.length) return problems;

  const byId = new Map(ok.map((t) => [t.id, t]));
  for (const t of ok)
    for (const d of new Set(t.depends_on)) {
      if (byId.has(d)) continue;
      const near = ok.find((x) => x.id.toLowerCase() === d.toLowerCase());
      problems.push(`task ${t.id} depends on unknown task ${d}${near ? ` (ids are case-sensitive; did you mean ${near.id}?)` : ""}`);
    }
  if (problems.length) return problems;

  const cycle = findCycle(ok);
  if (cycle) return [`dependency cycle: ${cycle.join(" -> ")}; remove one of these depends_on edges`];

  // Ownership: two tasks with no dependency path between them may run in either
  // order (or concurrently, with area leases), so their write areas must be disjoint.
  const memo = new Map<string, Set<string>>();
  const ancestors = (id: string): Set<string> => {
    let s = memo.get(id);
    if (s) return s;
    s = new Set();
    for (const d of byId.get(id)!.depends_on) {
      s.add(d);
      for (const a of ancestors(d)) s.add(a);
    }
    memo.set(id, s);
    return s;
  };
  for (let i = 0; i < ok.length; i++)
    for (let j = i + 1; j < ok.length; j++) {
      const a = ok[i]!;
      const b = ok[j]!;
      if (ancestors(a.id).has(b.id) || ancestors(b.id).has(a.id)) continue;
      const shared = a.area.flatMap((ga) => b.area.filter((gb) => globsOverlap(ga, gb)).map((gb) => (ga === gb ? JSON.stringify(ga) : `${JSON.stringify(ga)} vs ${JSON.stringify(gb)}`)));
      if (shared.length)
        problems.push(`ownership conflict: tasks ${a.id} and ${b.id} have no dependency path between them but their areas overlap (${shared.join(", ")}), so their merges can conflict; make one depend on the other, merge them into one task, or give them disjoint areas`);
    }
  return problems;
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

/** A dependency cycle as a closed path of ids, or null. Assumes every dependency exists. */
function findCycle(tasks: Task[]): string[] | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of [...byId.get(id)!.depends_on].sort()) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

/** Dependency order (ties by id). Call only on a plan `validateDag` accepted. */
export function topoOrder(tasks: Task[]): Task[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out: Task[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (t: Task) => {
    if (state.get(t.id) === 2) return;
    if (state.get(t.id) === 1) throw new Error(`dependency cycle through ${t.id}`);
    state.set(t.id, 1);
    for (const d of [...t.depends_on].sort()) {
      const dep = byId.get(d);
      if (!dep) throw new Error(`task ${t.id} depends on unknown task ${d}`);
      visit(dep);
    }
    state.set(t.id, 2);
    out.push(t);
  };
  [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1)).forEach(visit);
  return out;
}
