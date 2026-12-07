import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter } from "../../core/types.ts";
import { Crash, DurableContext, UnknownOutcome } from "../../durable/context.ts";
import { FileJournalStore } from "../../durable/journal.ts";
import { recordRunEnv } from "../../env/probe.ts";
import { LocalSandbox, type Sandbox } from "../../sandbox/sandbox.ts";
import { tail } from "../../tools/code.ts";
import { runCodingAgent } from "../coding/index.ts";
import { CaseFile, PhaseFailed, runPhase, submitTool, type Models, type Profile } from "../common.ts";

/**
 * H.04 Multi-Agent Orchestration (design doc 05-harnesses/multi-agent.md), v0:
 * decompose → validate DAG → for each ready task: Coding Agent in its own
 * worktree → re-derive the result from git (E17) → merge queue with gates →
 * supervisor (retry / drop) → global acceptance.
 *
 * v0 executes tasks one at a time in dependency order (the "standard"
 * profile); parallel execution with area leases is the elite profile.
 */

export const HARNESS_VERSION = "0.2.0";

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

const strArr = { type: "array", items: { type: "string" } };

/** The run id used when none is given: re-running the same goal resumes it. */
export function defaultRunId(cfg: Pick<MultiConfig, "goal">): string {
  return `multi-${hash(cfg.goal).slice(0, 10)}`;
}

export async function runMultiAgent(cfg: MultiConfig): Promise<MultiOutcome> {
  const runId = cfg.runId ?? defaultRunId(cfg);
  const runDir = join(cfg.repo, ".harness", "runs", runId);
  const ctx = new DurableContext(new FileJournalStore(join(runDir, "journal.jsonl")), {
    runId,
    ...(cfg.crashAfterAppends !== undefined ? { crashAfterAppends: cfg.crashAfterAppends } : {}),
  });
  const sb: Sandbox = new LocalSandbox(cfg.repo);
  const kase = new CaseFile<MultiCase>(ctx, join(runDir, "case.json"), { goal: cfg.goal });
  const main = { model: cfg.models.main, adapter: cfg.adapter };
  const integration = `hk/${runId}/integration`;
  const wtRoot = `.harness/worktrees/${runId}`;
  const maxAttempts = cfg.maxAttempts ?? 2;

  try {
    ctx.emit("run.started", { harness: "multi-agent", version: HARNESS_VERSION, models: cfg.models, goal_hash: hash(cfg.goal), env_hash: await recordRunEnv(runDir, sb) });
    await git(ctx, sb, "setup.integration", `grep -qx '.harness/' .git/info/exclude 2>/dev/null || echo '.harness/' >> .git/info/exclude; [ -d '${wtRoot}/integration' ] || git worktree add -q -B '${integration}' '${wtRoot}/integration' HEAD`);

    // P0 Decompose into vertical slices (E16) with acceptance criteria (E5)
    const plan = (
      await runPhase<{ tasks: Task[]; global_acceptance: string; assumptions: string[] }>(ctx, {
        phase: "decompose",
        ...main,
        system: `You are the supervisor of a multi-agent coding harness. Decompose the goal into a small DAG of VERTICAL slices: each task is independently verifiable, touches at most 2-3 files, and has a shell acceptance_command that passes only when it is done. Give each task the path globs it may change (area) and paths it must not touch (do_not_modify). Mark purely mechanical tasks. Prefer fewer, well-bounded tasks. Record assumptions. Call submit_dag once.`,
        input: `Goal:\n${cfg.goal}`,
        tools: [],
        submit: submitTool("submit_dag", "Submit the task DAG.", {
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
        }, (p: { tasks: Task[] }) => validateDag(p.tasks)),
        maxSteps: 4,
      })
    ).output;
    const order = topoOrder(plan.tasks);
    kase.set("tasks", plan.tasks);
    kase.set("global_acceptance", plan.global_acceptance);

    const runs: NonNullable<MultiCase["runs"]> = [];
    const merged: string[] = [];
    const dropped: NonNullable<MultiCase["dropped"]> = [];
    const log: NonNullable<MultiCase["supervisor_log"]> = [];

    for (const task of order) {
      const blockedBy = task.depends_on.find((d) => dropped.some((x) => x.task === d));
      if (blockedBy) {
        dropped.push({ task: task.id, reason: `dependency ${blockedBy} was dropped` });
        kase.set("dropped", [...dropped]);
        continue;
      }
      let objective = task.objective;
      const route = taskRoute(cfg, task);
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        ctx.emit("agent.delegated", { task: task.id, attempt, tier: route.tier, model: route.models.main });
        const result = await ctx.activity(`agent.task.${task.id}.${attempt}`, { task, objective, attempt }, async () => runTask(cfg, sb, runId, task, objective, attempt, integration, wtRoot), { effect: "sandbox" });
        ctx.emit("agent.returned", { task: task.id, attempt, tier: result.tier, model: result.model, outcome: result.outcome, violations: result.violations, acceptance_exit: result.acceptance_exit });
        runs.push({ task: task.id, attempt, result });
        kase.set("runs", [...runs]);

        let problem = result.outcome !== "success" ? `agent ${result.outcome}: ${result.reason ?? ""}` : result.violations.length ? `scope violations: ${result.violations.join("; ")}` : result.acceptance_exit !== 0 ? `acceptance command failed (exit ${result.acceptance_exit})` : null;
        if (!problem) {
          const m = await git(ctx, sb, `merge.${task.id}.${attempt}`, `cd '${wtRoot}/integration' && (git merge --no-ff -q -m 'merge: ${task.id} ${task.title.replace(/'/g, "")}' '${result.branch}' || (git merge --abort; exit 9)) && ${task.acceptance_command} && ${plan.global_acceptance}`);
          ctx.emit("verify.result", { phase: "merge", task: task.id, pass: m.exit_code === 0, exit_code: m.exit_code });
          if (m.exit_code === 0) {
            merged.push(task.id);
            kase.set("merged", [...merged]);
            break;
          }
          problem = m.exit_code === 9 ? "merge conflict with the integration branch" : `gates failed on the integration branch:\n${m.output}`;
          if (m.exit_code !== 9) await git(ctx, sb, `merge.revert.${task.id}.${attempt}`, `cd '${wtRoot}/integration' && git reset -q --hard HEAD~1`);
        }

        // Supervisor: decides retry or drop; never marks anything done (only gates do).
        const decision = (
          await runPhase<{ action: "retry" | "drop"; reason: string; revised_objective: string }>(ctx, {
            phase: `supervise.${task.id}.${attempt}`,
            ...main,
            system: "You supervise task agents. A task attempt failed its checks. Decide: retry (with a sharper objective that addresses the failure) or drop (with the reason). You cannot mark a task done; only its acceptance checks can.",
            input: `Task: ${JSON.stringify(task)}\nAttempt ${attempt} of ${maxAttempts}.\nFailure: ${problem}\nAgent's own claims are not evidence; the failure above was derived by code from the repository.`,
            tools: [],
            submit: submitTool("submit_supervision", "Submit the decision.", {
              properties: { action: { enum: ["retry", "drop"] }, reason: { type: "string" }, revised_objective: { type: "string" } },
              required: ["action", "reason", "revised_objective"],
            }),
            maxSteps: 3,
          })
        ).output;
        log.push({ task: task.id, action: decision.action, reason: decision.reason });
        kase.set("supervisor_log", [...log]);
        if (decision.action === "drop" || attempt === maxAttempts) {
          dropped.push({ task: task.id, reason: decision.action === "drop" ? decision.reason : `failed after ${maxAttempts} attempts: ${problem}` });
          kase.set("dropped", [...dropped]);
          break;
        }
        objective = decision.revised_objective;
      }
    }

    // P5 Accept on the integrated branch
    const final = await git(ctx, sb, "accept", `cd '${wtRoot}/integration' && ${plan.global_acceptance}`);
    kase.set("final", { acceptance_exit: final.exit_code, integration_branch: integration });
    const ok = final.exit_code === 0 && dropped.length === 0;
    ctx.emit("run.finished", { outcome: ok ? "success" : "failed", merged, dropped: dropped.map((d) => d.task) });
    return ok
      ? { outcome: "success", runId, runDir, case: kase.data, integrationBranch: integration }
      : { outcome: "failed", reason: dropped.length ? `dropped: ${dropped.map((d) => `${d.task} (${d.reason})`).join("; ")}` : "global acceptance failed", runId, runDir, case: kase.data, integrationBranch: integration };
  } catch (err) {
    if (err instanceof Crash) return { outcome: "crashed", runId, runDir, case: kase.data };
    if (err instanceof UnknownOutcome) return { outcome: "suspended", reason: err.message, runId, runDir, case: kase.data };
    if (err instanceof PhaseFailed) {
      ctx.emit("run.finished", { outcome: "failed", reason: err.message });
      return { outcome: "failed", reason: err.message, runId, runDir, case: kase.data };
    }
    throw err;
  }
}

/** One task attempt: fresh worktree from the integration branch, Coding Agent, then code re-derives the result. */
async function runTask(cfg: MultiConfig, sb: Sandbox, runId: string, task: Task, objective: string, attempt: number, integration: string, wtRoot: string): Promise<TaskResult> {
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
    profile: cfg.taskProfile ?? "standard",
    runId: `${runId}.${task.id}.a${attempt}`,
    commit: true,
  });
  // E17: never trust the agent's account; derive files and acceptance from git.
  const wsb = new LocalSandbox(worktree);
  const files = (await wsb.exec(`git diff --name-only '${base}'..HEAD`)).stdout.trim().split("\n").filter(Boolean);
  const violations = [
    ...files.filter((f) => !task.area.some((g) => globMatch(g, f))).map((f) => `${f} is outside the task area`),
    ...files.filter((f) => task.do_not_modify.some((g) => globMatch(g, f))).map((f) => `${f} is on the do-not-modify list`),
  ];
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
export function taskRoute(cfg: Pick<MultiConfig, "models" | "adapter" | "taskAdapter" | "workerAdapter">, task: Pick<Task, "mechanical">): { tier: "main" | "worker"; models: Models; adapter: ModelAdapter; reviewerAdapter?: ModelAdapter } {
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

async function git(ctx: DurableContext, sb: Sandbox, name: string, command: string) {
  return ctx.activity(name, { command }, async () => {
    const r = await sb.exec(command);
    return { exit_code: r.exit_code, output: tail(r.stdout + r.stderr, 2000) };
  }, { effect: "sandbox" });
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

// ── Globs ──────────────────────────────────────────────────────────────────
// `*` and `?` stay within one path segment; `**` as a whole segment spans zero
// or more whole segments; `[abc]`, `[a-z]`, `[!x]` and `[^x]` are character
// classes; a leading `./` is ignored; matching is case-sensitive.

type CharSet = { neg: boolean; ranges: [string, string][] };
type Atom = { k: "lit"; c: string } | { k: "any" } | { k: "set"; set: CharSet } | { k: "star" };
type Segment = "**" | Atom[];

function parseSegment(seg: string): Segment {
  if (seg === "**") return "**";
  const atoms: Atom[] = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === "*") {
      while (seg[i + 1] === "*") i++;
      atoms.push({ k: "star" });
    } else if (c === "?") atoms.push({ k: "any" });
    else if (c === "[") {
      const cls = parseClass(seg, i);
      if (cls) {
        atoms.push({ k: "set", set: cls.set });
        i = cls.end;
      } else atoms.push({ k: "lit", c });
    } else atoms.push({ k: "lit", c });
  }
  return atoms;
}

/** Parse `[...]` starting at `start`; null when unterminated (then `[` is literal). */
function parseClass(s: string, start: number): { set: CharSet; end: number } | null {
  let i = start + 1;
  const neg = s[i] === "!" || s[i] === "^";
  if (neg) i++;
  const ranges: [string, string][] = [];
  for (let first = true; i < s.length; i++, first = false) {
    const c = s[i]!;
    if (c === "]" && !first) return { set: { neg, ranges }, end: i };
    if (s[i + 1] === "-" && s[i + 2] !== undefined && s[i + 2] !== "]") {
      ranges.push([c, s[i + 2]!]);
      i += 2;
    } else ranges.push([c, c]);
  }
  return null;
}

function parseGlob(glob: string): Segment[] {
  return glob.replace(/^\.\//, "").split("/").map(parseSegment);
}

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

function atomRe(a: Atom): string {
  if (a.k === "lit") return escapeRe(a.c);
  if (a.k === "any") return "[^/]";
  if (a.k === "star") return "[^/]*";
  const body = a.set.ranges.map(([lo, hi]) => (lo === hi ? escapeRe(lo) : `${escapeRe(lo)}-${escapeRe(hi)}`)).join("");
  return a.set.neg ? `(?!/)[^${body}]` : `[${body}]`;
}

export function globMatch(glob: string, path: string): boolean {
  const segs = parseGlob(glob);
  const re = segs
    .map((s, i) => {
      const last = i === segs.length - 1;
      if (s === "**") return last ? ".*" : "(?:[^/]*/)*";
      return s.map(atomRe).join("") + (last ? "" : "/");
    })
    .join("");
  return new RegExp(`^${re}$`).test(path.replace(/^\.\//, ""));
}

function charsMeet(a: Atom, b: Atom): boolean {
  if (a.k === "any" || b.k === "any") return true;
  const inSet = (c: string, s: CharSet) => s.ranges.some(([lo, hi]) => c >= lo && c <= hi) !== s.neg;
  if (a.k === "lit" && b.k === "lit") return a.c === b.c;
  if (a.k === "lit" && b.k === "set") return inSet(a.c, b.set);
  if (a.k === "set" && b.k === "lit") return inSet(b.c, a.set);
  if (a.k === "set" && b.k === "set") {
    if (a.set.neg || b.set.neg) return true; // conservative
    return a.set.ranges.some(([alo, ahi]) => b.set.ranges.some(([blo, bhi]) => alo <= bhi && blo <= ahi));
  }
  return true;
}

/** Can one path segment match both segment patterns? */
function segmentsMeet(a: Atom[], b: Atom[]): boolean {
  const seen = new Set<string>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i];
    const y = b[j];
    if (x?.k === "star" && (go(i + 1, j) || (y !== undefined && y.k !== "star" && go(i, j + 1)))) return true;
    if (y?.k === "star" && (go(i, j + 1) || (x !== undefined && x.k !== "star" && go(i + 1, j)))) return true;
    return x !== undefined && y !== undefined && x.k !== "star" && y.k !== "star" && charsMeet(x, y) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/**
 * Could some path match both globs? Decided exactly for literals, `*`, `?`,
 * `**` and positive character classes; conservative (reports an overlap) for
 * negated classes. Equal concrete paths overlap; so do `src/**` and `src/api/*.js`.
 */
export function globsOverlap(g1: string, g2: string): boolean {
  const a = parseGlob(g1);
  const b = parseGlob(g2);
  const seen = new Set<string>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const x = a[i];
    const y = b[j];
    if (x === "**" && (go(i + 1, j) || (y !== undefined && go(i, j + 1)))) return true;
    if (y === "**" && (go(i, j + 1) || (x !== undefined && go(i + 1, j)))) return true;
    return x !== undefined && y !== undefined && x !== "**" && y !== "**" && segmentsMeet(x, y) && go(i + 1, j + 1);
  };
  return go(0, 0);
}
