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

export const HARNESS_VERSION = "0.1.0";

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

type TaskResult = { outcome: string; reason?: string; files: string[]; violations: string[]; acceptance_exit: number; branch: string; attempt: number };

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
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const result = await ctx.activity(`agent.task.${task.id}.${attempt}`, { task, objective, attempt }, async () => runTask(cfg, sb, runId, task, objective, attempt, integration, wtRoot), { effect: "sandbox" });
        ctx.emit("agent.returned", { task: task.id, attempt, outcome: result.outcome, violations: result.violations, acceptance_exit: result.acceptance_exit });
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
  const adapter = task.mechanical && cfg.workerAdapter ? cfg.workerAdapter : (cfg.taskAdapter ?? cfg.adapter);
  const child = await runCodingAgent({
    repo: worktree,
    task: `[task:${task.id} attempt:${attempt}] ${objective}\n\nAcceptance: \`${task.acceptance_command}\` must pass.\nYou may only change: ${task.area.join(", ")}.\nDo not modify: ${task.do_not_modify.join(", ") || "(nothing listed)"}.`,
    models: cfg.models,
    adapter,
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
  return { outcome: child.outcome, ...(child.reason ? { reason: child.reason } : {}), files, violations, acceptance_exit: acceptance.exit_code, branch, attempt };
}

async function git(ctx: DurableContext, sb: Sandbox, name: string, command: string) {
  return ctx.activity(name, { command }, async () => {
    const r = await sb.exec(command);
    return { exit_code: r.exit_code, output: tail(r.stdout + r.stderr, 2000) };
  }, { effect: "sandbox" });
}

export function validateDag(tasks: Task[]): string | null {
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) return `duplicate task id ${t.id}`;
    ids.add(t.id);
    if (!t.acceptance_command.trim()) return `task ${t.id} has no acceptance_command`;
    if (t.area.length === 0) return `task ${t.id} has no area`;
  }
  for (const t of tasks) for (const d of t.depends_on) if (!ids.has(d)) return `task ${t.id} depends on unknown task ${d}`;
  try {
    topoOrder(tasks);
  } catch (e) {
    return (e as Error).message;
  }
  return null;
}

export function topoOrder(tasks: Task[]): Task[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out: Task[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (t: Task) => {
    if (state.get(t.id) === 2) return;
    if (state.get(t.id) === 1) throw new Error(`dependency cycle through ${t.id}`);
    state.set(t.id, 1);
    for (const d of [...t.depends_on].sort()) visit(byId.get(d)!);
    state.set(t.id, 2);
    out.push(t);
  };
  [...tasks].sort((a, b) => (a.id < b.id ? -1 : 1)).forEach(visit);
  return out;
}

// `*` and `?` stay within one path segment; `**/` spans zero or more whole segments.
export function globMatch(glob: string, path: string): boolean {
  const re = glob
    .replace(/^\.\//, "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "§S")
    .replace(/\*\*/g, "§A")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/§S/g, "(?:.*/)?")
    .replace(/§A/g, ".*");
  return new RegExp(`^${re}$`).test(path.replace(/^\.\//, ""));
}
