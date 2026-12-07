import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelAdapter, StepRequest, StepResult } from "../core/types.ts";
import { HARNESS_VERSION as CODING_VERSION, runCodingAgent } from "../harnesses/coding/index.ts";
import { PhaseScriptAdapter, type Profile } from "../harnesses/common.ts";
import { HARNESS_VERSION as MULTI_VERSION, runMultiAgent, type Task } from "../harnesses/multi/index.ts";
import { HARNESS_VERSION as RESEARCH_VERSION, runResearchAgent, type Claim } from "../harnesses/research/index.ts";
import { FixtureSources } from "../harnesses/research/sources.ts";
import { HARNESS_VERSION as TRIAGE_VERSION, runTriageAgent, type TriageDecision } from "../harnesses/triage/index.ts";
import type { Issue } from "../harnesses/triage/tracker.ts";
import { call, firstUserText } from "./adapters.ts";
import { execGrade, matchGrade, researchGrade, type Answer, type Grade } from "./graders.ts";
import { readHidden, type LoadedTask } from "./suites.ts";

/**
 * One driver per harness: prepare a task's workspace, run the harness with a
 * given model adapter, grade the result, and build the scripted known-good
 * trajectory (oracle) used by `--sanity oracle`.
 */

export type HarnessOutcome = { outcome: string; reason?: string; runDir: string; data: Record<string, unknown> };

export type Driver = {
  harness: string;
  version: string;
  prepare(task: LoadedTask, dir: string): void;
  run(task: LoadedTask, dir: string, adapter: ModelAdapter, model: string, runId: string): Promise<HarnessOutcome>;
  grade(task: LoadedTask, dir: string, out: HarnessOutcome): Promise<Grade>;
  oracle(task: LoadedTask): ModelAdapter;
};

const GIT_ENV = { ...process.env, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z", GIT_AUTHOR_NAME: "eval", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "eval", GIT_COMMITTER_EMAIL: "eval@example.com" };

/** Copy a task workspace into `<dir>/repo` as a fresh git repository with a fixed initial commit. */
export function prepareRepo(workspace: string, dir: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  cpSync(workspace, repo, { recursive: true });
  execSync("git init -q -b main && git add -A && git commit -q -m 'initial fixture' && git config user.email eval@example.com && git config user.name eval", { cwd: repo, env: GIT_ENV, stdio: "ignore" });
  return repo;
}

const opt = <T>(task: LoadedTask, key: string, fallback: T): T => (task.spec[key] as T | undefined) ?? (task.suite.defaults?.[key] as T | undefined) ?? fallback;

/* ---------------------------------- coding --------------------------------- */

export type CodingOracle = {
  intake: Record<string, unknown>;
  spec?: { files: Record<string, string>; command: string; rationale?: string } | null;
  localization: { path: string; symbol?: string }[];
  create?: Record<string, string>;
  edits?: { path: string; old: string; new: string }[];
  check?: string;
};

/** Phase scripts for a Coding Agent run that does exactly the known-good change. */
export function codingOracleScripts(o: CodingOracle): Record<string, StepResult[]> {
  const implement: StepResult[] = [];
  for (const [path, content] of Object.entries(o.create ?? {})) implement.push(call("code_create", { path, content }));
  const viewed = new Set<string>();
  for (const e of o.edits ?? []) {
    if (!viewed.has(e.path)) implement.push(call("code_view", { path: e.path }));
    viewed.add(e.path);
    implement.push(call("code_edit", { path: e.path, old: e.old, new: e.new }));
  }
  if (o.check ?? o.spec?.command) implement.push(call("shell_run", { command: o.check ?? o.spec!.command }));
  implement.push(call("submit_implementation", { summary: String(o.intake["summary"] ?? "implemented") }));
  const approve = [call("submit_review", { verdict: "approve", issues: [] })];
  return {
    intake: [call("submit_intake", o.intake)],
    ...(o.spec
      ? {
          specify: [
            ...Object.entries(o.spec.files).map(([path, content]) => call("code_create", { path, content })),
            call("shell_run", { command: o.spec.command }),
            call("submit_spec", { test_files: Object.keys(o.spec.files), command: o.spec.command, rationale: o.spec.rationale ?? "executable spec for the task" }),
          ],
        }
      : {}),
    localize: [
      call("submit_localization", {
        hypotheses: [{ summary: String(o.intake["summary"] ?? "change"), locations: o.localization.map((l) => ({ path: l.path, ...(l.symbol ? { symbol: l.symbol } : {}) })), confidence: 0.9 }],
        related_tests: Object.keys(o.spec?.files ?? {}),
      }),
    ],
    implement,
    "review.skeptic": approve,
    "review.architect": approve,
    "review.minimalist": approve,
  };
}

export const codingDriver: Driver = {
  harness: "coding",
  version: CODING_VERSION,
  prepare(task, dir) {
    prepareRepo(task.workspace, dir);
  },
  async run(task, dir, adapter, model, runId) {
    const commands = opt<{ test?: string; lint?: string } | undefined>(task, "commands", undefined);
    const out = await runCodingAgent({
      repo: join(dir, "repo"),
      task: String(task.spec["task"]),
      models: { main: model, reviewer: model },
      adapter,
      profile: opt<Profile>(task, "profile", "standard"),
      runId,
      ...(commands ? { commands } : {}),
    });
    return { outcome: out.outcome, ...(out.reason ? { reason: out.reason } : {}), runDir: out.runDir, data: { commits: out.commits.length } };
  },
  grade(task, dir) {
    return execGrade({ tree: join(dir, "repo"), hiddenTests: join(task.hidden, "tests"), command: opt(task, "hidden_command", String(task.suite.grader["command"])) });
  },
  oracle(task) {
    return new PhaseScriptAdapter(codingOracleScripts(readHidden<CodingOracle>(task, "oracle.json")));
  },
};

/* ---------------------------------- triage --------------------------------- */

type MetricRef = { name: string; unit: string; from: { metric: string; field: string } };
export type TriageOracle = {
  repro?: { files: Record<string, string>; command: string; expected_signature: string; notes?: string } | null;
  observe?: { calls: { name: string; input: Record<string, unknown> }[]; summary: string; onset: string | null; candidate_changes: string[] };
  root_cause?: Record<string, unknown>[];
  decision: Omit<TriageDecision, "impact"> & { impact?: { summary: string; metrics: MetricRef[] } };
  duplicate_evidence?: string[];
};
type Labels = { expected: Record<string, unknown>; weights?: Record<string, number> };

function recordedQuery(req: StepRequest, metric: string): { id: string; result: Record<string, unknown> } {
  const line = firstUserText(req)
    .split("\n")
    .find((l) => l.startsWith("query_id ") && l.includes(`"metric":"${metric}"`));
  if (!line) throw new Error(`triage oracle: no recorded query for metric ${metric}`);
  const [, id, json] = /^query_id (\S+): .* → (\{.*\})$/.exec(line)!;
  return { id: id!, result: JSON.parse(json!) as Record<string, unknown> };
}

export function triageOracleAdapter(o: TriageOracle, labels: Labels): ModelAdapter {
  const dupOf = labels.expected["duplicate_of"] as string | null | undefined;
  return new PhaseScriptAdapter({
    dedupe: [
      (req) => {
        const ids = [...firstUserText(req).matchAll(/<candidate id="([^"]+)"/g)].map((m) => m[1]!);
        return call("submit_dedupe", {
          verdicts: ids.map((id) => (id === dupOf ? { issue_id: id, verdict: "same_root_cause", evidence: o.duplicate_evidence ?? ["same error signature and code path"] } : { issue_id: id, verdict: "different", evidence: [] })),
        });
      },
    ],
    reproduce: o.repro
      ? [
          ...Object.entries(o.repro.files).map(([path, content]) => call("code_create", { path, content })),
          call("submit_repro", { reproduced: true, command: o.repro.command, files: Object.keys(o.repro.files), expected_signature: o.repro.expected_signature, notes: o.repro.notes ?? "" }),
        ]
      : [call("submit_repro", { reproduced: false, command: "", files: [], expected_signature: "", notes: "Not reproducible from the report alone." })],
    observe: [
      ...(o.observe?.calls ?? []).map((c) => call(c.name, c.input)),
      call("submit_observation", { summary: o.observe?.summary ?? "No relevant signal.", onset: o.observe?.onset ?? null, candidate_changes: o.observe?.candidate_changes ?? [] }),
    ],
    root_cause: [call("submit_root_cause", { hypotheses: o.root_cause ?? [] })],
    classify: [
      (req) => {
        const { impact, ...rest } = o.decision;
        const metrics = (impact?.metrics ?? []).map((m) => {
          const q = recordedQuery(req, m.from.metric);
          return { name: m.name, value: q.result[m.from.field] as number, unit: m.unit, query_id: q.id, field: `/${m.from.field}` };
        });
        return call("submit_decision", { ...rest, ...(impact ? { impact: { summary: impact.summary, metrics } } : {}) });
      },
    ],
  });
}

export const triageDriver: Driver = {
  harness: "triage",
  version: TRIAGE_VERSION,
  prepare(task, dir) {
    prepareRepo(task.workspace, dir);
    const issue = task.spec["issue"] as Issue;
    const others = (task.spec["tracker"] as Issue[] | undefined) ?? [];
    writeFileSync(join(dir, "tracker.json"), JSON.stringify({ issues: [issue, ...others], comments: [] }, null, 2));
  },
  async run(task, dir, adapter, model, runId) {
    const obs = task.spec["observability"] as string | undefined;
    const out = await runTriageAgent({
      repo: join(dir, "repo"),
      issue: task.spec["issue"] as Issue,
      trackerPath: join(dir, "tracker.json"),
      ...(obs ? { observabilityFixture: resolve(task.dir, obs) } : {}),
      models: { main: model, worker: model },
      adapter,
      profile: opt<Profile>(task, "profile", "standard"),
      runId,
    });
    return { outcome: out.outcome, ...(out.reason ? { reason: out.reason } : {}), runDir: out.runDir, data: { decision: out.decision ?? null } };
  },
  async grade(task, _dir, out) {
    const labels = readHidden<Labels>(task, "labels.json");
    return matchGrade(labels.expected, (out.data["decision"] as Record<string, unknown> | null) ?? undefined, labels.weights);
  },
  oracle(task) {
    return triageOracleAdapter(readHidden<TriageOracle>(task, "oracle.json"), readHidden<Labels>(task, "labels.json"));
  },
};

/* --------------------------------- research -------------------------------- */

export type ResearchOracle = {
  scope: { tier: string; assumptions: string[]; boundaries: string[] };
  plan: { id: string; question: string; boundaries: string; angle: string }[];
  findings: Record<string, { fetch: string[]; findings: { text: string; evidence: { url: string; quote: string }[]; confidence: number }[] }>;
  report: string;
  open_questions?: string[];
};

export function researchOracleAdapter(o: ResearchOracle): ModelAdapter {
  const scripts: Record<string, StepResult[]> = {
    scope: [call("submit_scope", o.scope)],
    plan: [call("submit_plan", { sub_questions: o.plan })],
    write: [call("submit_report", { report: o.report, open_questions: o.open_questions ?? [] })],
  };
  for (const [sq, f] of Object.entries(o.findings)) {
    scripts[`research.w1.${sq}`] = [...f.fetch.map((url) => call("web_fetch", { url })), call("submit_findings", { findings: f.findings, leads: [], dead_ends: [] })];
  }
  for (let n = 1; n <= 3; n++) scripts[`gaps.w${n}`] = [call("submit_gaps", { saturated: true, next: [], contradictions: [] })];
  return new PhaseScriptAdapter(scripts);
}

export const researchDriver: Driver = {
  harness: "research",
  version: RESEARCH_VERSION,
  prepare(_task, dir) {
    mkdirSync(join(dir, "work"), { recursive: true });
  },
  async run(task, dir, adapter, model, runId) {
    const out = await runResearchAgent({
      workdir: join(dir, "work"),
      question: String(task.spec["question"]),
      sources: new FixtureSources(resolve(task.dir, String(task.spec["corpus"]))),
      models: { main: model, worker: model },
      adapter,
      profile: opt<Profile>(task, "profile", "standard"),
      runId,
      today: opt(task, "today", "2026-12-07"),
    });
    return { outcome: out.outcome, ...(out.reason ? { reason: out.reason } : {}), runDir: out.runDir, data: { report: out.report ?? null, claims: out.case.claims ?? [] } };
  },
  grade(task, _dir, out) {
    return researchGrade({
      report: (out.data["report"] as string | null) ?? undefined,
      claims: out.data["claims"] as Claim[],
      sources: new FixtureSources(resolve(task.dir, String(task.spec["corpus"]))),
      answer: readHidden<Answer>(task, "answer.json"),
    });
  },
  oracle(task) {
    return researchOracleAdapter(readHidden<ResearchOracle>(task, "oracle.json"));
  },
};

/* ---------------------------------- multi ---------------------------------- */

export type MultiOracle = { dag: { tasks: Task[]; global_acceptance: string; assumptions: string[] }; children: Record<string, CodingOracle> };

class MultiOracleAdapter implements ModelAdapter {
  readonly provider = "scripted";
  private readonly parent: PhaseScriptAdapter;
  private readonly children = new Map<string, PhaseScriptAdapter>();
  constructor(o: MultiOracle) {
    this.parent = new PhaseScriptAdapter({ decompose: [call("submit_dag", o.dag)] });
    for (const [id, c] of Object.entries(o.children)) this.children.set(id, new PhaseScriptAdapter(codingOracleScripts(c)));
  }
  async step(req: StepRequest): Promise<StepResult> {
    const m = /\[task:(\S+) attempt:\d+\]/.exec(firstUserText(req));
    if (!m) return this.parent.step(req);
    const child = this.children.get(m[1]!);
    if (!child) throw new Error(`multi oracle: no child script for task ${m[1]}`);
    return child.step(req);
  }
}

export const multiDriver: Driver = {
  harness: "multi",
  version: MULTI_VERSION,
  prepare(task, dir) {
    prepareRepo(task.workspace, dir);
  },
  async run(task, dir, adapter, model, runId) {
    const out = await runMultiAgent({
      repo: join(dir, "repo"),
      goal: String(task.spec["goal"]),
      models: { main: model, reviewer: model, worker: model },
      adapter,
      taskProfile: opt<Profile>(task, "task_profile", "standard"),
      runId,
    });
    return {
      outcome: out.outcome,
      ...(out.reason ? { reason: out.reason } : {}),
      runDir: out.runDir,
      data: { integration_branch: out.integrationBranch ?? `hk/${runId}/integration`, merged: out.case.merged ?? [], dropped: out.case.dropped ?? [] },
    };
  },
  async grade(task, dir, out) {
    const repo = join(dir, "repo");
    const branch = String(out.data["integration_branch"]);
    const tree = mkdtempSync(join(tmpdir(), "hk-eval-integration-"));
    try {
      try {
        execFileSync("sh", ["-c", `git archive '${branch}' | tar -x -C '${tree}'`], { cwd: repo, stdio: "ignore" });
      } catch {
        return { pass: false, score: 0, details: { error: `integration branch ${branch} not found` } };
      }
      const g = await execGrade({ tree, hiddenTests: join(task.hidden, "tests"), command: opt(task, "hidden_command", String(task.suite.grader["command"])) });
      return { ...g, details: { ...g.details, graded_ref: branch } };
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  },
  oracle(task) {
    return new MultiOracleAdapter(readHidden<MultiOracle>(task, "oracle.json"));
  },
};

export const DRIVERS: Record<string, Driver> = { coding: codingDriver, triage: triageDriver, research: researchDriver, multi: multiDriver };

export function hiddenExists(task: LoadedTask): boolean {
  return existsSync(task.hidden);
}
