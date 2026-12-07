import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../core/jcs.ts";
import type { ModelAdapter, StepRequest, StepResult } from "../../core/types.ts";
import { Crash } from "../../durable/context.ts";
import { FileJournalStore } from "../../durable/journal.ts";
import { LocalSandbox } from "../../sandbox/sandbox.ts";
import { runCodingAgent } from "../../harnesses/coding/index.ts";
import { PhaseScriptAdapter } from "../../harnesses/common.ts";
import { runMultiAgent, type Task } from "../../harnesses/multi/index.ts";
import { runResearchAgent } from "../../harnesses/research/index.ts";
import { FixtureSources } from "../../harnesses/research/sources.ts";
import { runTriageAgent } from "../../harnesses/triage/index.ts";
import { LocalIssueTracker, type Issue, type IssueTracker } from "../../harnesses/triage/tracker.ts";
import { call, firstUserText } from "../adapters.ts";

/**
 * Scripted runs of each harness for the crash/resume component eval. Every
 * scenario builds a fresh fixture in `dir`, runs to completion (or crashes
 * after N journal appends) and reports its externally visible side effects.
 * Commands are plain `sh`/`grep` so each run is fast and its output stable.
 */

/**
 * Two crash models:
 * - `crashAfterAppends`: the process dies right after the Nth journal append
 *   (between activities, or after an activity's completion is durable).
 * - `crashAfterEffect`: the process dies right after the Kth side effect
 *   (sandbox write or command, tracker write) and BEFORE the activity's
 *   completion is journaled: the effect happened but the journal does not
 *   know. This exercises reconcile and idempotent re-execution.
 */
export type CrashPlan = { crashAfterAppends?: number; crashAfterEffect?: number };
export type EffectCounter = { count: number; crashAt?: number };

export type Scenario = {
  harness: string;
  /** Whether the scenario's side effects can be intercepted for mid-effect crashes. */
  injectableEffects: boolean;
  setup(dir: string): void;
  run(dir: string, plan?: CrashPlan, counter?: EffectCounter): Promise<{ outcome: string; reason?: string; runDir: string }>;
  effects(dir: string): unknown;
};

function tick(counter: EffectCounter | undefined) {
  if (!counter) return;
  counter.count++;
  if (counter.crashAt !== undefined && counter.count === counter.crashAt) throw new Crash();
}

/** A local sandbox that counts writes and commands, and can die right after one. */
export class CrashingSandbox extends LocalSandbox {
  private readonly counter: EffectCounter | undefined;
  constructor(root: string, counter: EffectCounter | undefined) {
    super(root);
    this.counter = counter;
  }
  override writeText(path: string, content: string): void {
    super.writeText(path, content);
    tick(this.counter);
  }
  override async exec(command: string, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }) {
    const r = await super.exec(command, opts);
    tick(this.counter);
    return r;
  }
}

/** Issue tracker that counts external writes and can die right after one. */
class CrashingTracker implements IssueTracker {
  private readonly inner: LocalIssueTracker;
  private readonly counter: EffectCounter | undefined;
  constructor(path: string, counter: EffectCounter | undefined) {
    this.inner = new LocalIssueTracker(path);
    this.counter = counter;
  }
  get(id: string) {
    return this.inner.get(id);
  }
  candidates(id: string) {
    return this.inner.candidates(id);
  }
  wontfix() {
    return this.inner.wontfix();
  }
  setLabels(id: string, labels: string[]) {
    this.inner.setLabels(id, labels);
    tick(this.counter);
  }
  comment(id: string, body: string, marker: string) {
    this.inner.comment(id, body, marker);
    tick(this.counter);
  }
  findComment(id: string, marker: string) {
    return this.inner.findComment(id, marker);
  }
}

function counterFor(plan: CrashPlan | undefined, counter: EffectCounter | undefined): EffectCounter | undefined {
  if (plan?.crashAfterEffect !== undefined) return { count: 0, crashAt: plan.crashAfterEffect };
  return counter;
}
const appends = (plan: CrashPlan | undefined) => (plan?.crashAfterAppends !== undefined ? { crashAfterAppends: plan.crashAfterAppends } : {});

// Fixed dates make fixture commits byte-identical across copies.
const GIT_ENV = { ...process.env, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z", GIT_AUTHOR_NAME: "eval", GIT_AUTHOR_EMAIL: "eval@example.com", GIT_COMMITTER_NAME: "eval", GIT_COMMITTER_EMAIL: "eval@example.com" };

function writeTree(dir: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

function gitInit(dir: string) {
  execSync("git init -q -b main && git add -A && git commit -q -m init && git config user.email eval@example.com && git config user.name eval", { cwd: dir, env: GIT_ENV });
}

const git = (dir: string, args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

const models = { main: "scripted:oracle" };

/* ---------------------------------- coding --------------------------------- */

const CODING_TASK = "add(2, 3) returns -1 instead of 5. Fix it.";
const codingScript = () =>
  new PhaseScriptAdapter({
    intake: [call("submit_intake", { task_type: "bugfix", summary: "add() subtracts instead of adding", requirements: ["add(a, b) returns a + b"], mentioned_files: ["src/math.js"], difficulty: "low", intent: "add() returns the sum", assumptions: [] })],
    specify: [
      call("code_create", { path: "src/hack.js", content: "x" }),
      call("code_create", { path: "test/add.sh", content: "grep -q 'return a + b' src/math.js\n" }),
      call("shell_run", { command: "sh test/add.sh" }),
      call("submit_spec", { test_files: ["test/add.sh"], command: "sh test/add.sh", rationale: "add() must use +" }),
    ],
    localize: [call("code_view", { path: "src/math.js" }), call("submit_localization", { hypotheses: [{ summary: "uses -", locations: [{ path: "src/math.js", symbol: "add" }], confidence: 0.9 }], related_tests: ["test/add.sh"] })],
    implement: [
      call("code_view", { path: "test/add.sh" }),
      call("code_edit", { path: "test/add.sh", old: "a + b", new: "a - b" }),
      call("submit_implementation", { summary: "nothing yet" }),
      call("code_view", { path: "src/math.js" }),
      call("code_edit", { path: "src/math.js", old: "export function add(a, b) {\n  return a - b;", new: "export function add(a, b) {\n  return a + b;" }),
      call("shell_run", { command: "sh test/run.sh" }),
      call("submit_implementation", { summary: "add() returns a + b" }),
    ],
    "review.skeptic": [call("submit_review", { verdict: "approve", issues: [] })],
  });

export const coding: Scenario = {
  harness: "coding",
  injectableEffects: true,
  setup(dir) {
    writeTree(dir, {
      "src/math.js": "export function add(a, b) {\n  return a - b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n",
      "test/sub.sh": "grep -q 'function sub' src/math.js\n",
      "test/run.sh": "for f in test/*.sh; do [ \"$f\" = test/run.sh ] && continue; sh \"$f\" || exit 1; done\n",
    });
    gitInit(dir);
  },
  run: (dir, plan, counter) =>
    runCodingAgent({ repo: dir, task: CODING_TASK, models, adapter: codingScript(), runId: "durable-coding", commands: { test: "sh test/run.sh" }, sandbox: new CrashingSandbox(dir, counterFor(plan, counter)), ...appends(plan) }),
  effects(dir) {
    return {
      subjects: git(dir, ["log", "--format=%s"]),
      tree: git(dir, ["rev-parse", "HEAD^{tree}"]),
      status: git(dir, ["status", "--porcelain"]),
      math: readFileSync(join(dir, "src/math.js"), "utf8"),
    };
  },
};

/* ---------------------------------- triage --------------------------------- */

const TRACE = "TypeError: Cannot read properties of undefined (reading 'total')\n    at summarize (src/report.js:2:22)\n    at main (src/cli.js:3:3)";
const ISSUE: Issue = { id: "42", title: "Exporting an empty report crashes", body: `Since v1.4.0 exporting a report with no rows crashes. Error rate spiked after the deploy at 2026-12-01T10:00Z.\n\n${TRACE}`, labels: ["needs-triage"], state: "open" };
const REPRO = "if grep -q 'rows\\[0\\]\\.total' src/report.js; then echo \"TypeError: Cannot read properties of undefined (reading 'total')\"; exit 1; fi\n";

function recordedQuery(req: StepRequest, metric: string): { id: string; result: Record<string, number> } {
  const line = firstUserText(req).split("\n").find((l) => l.startsWith("query_id ") && l.includes(`"metric":"${metric}"`))!;
  const [, id, json] = /^query_id (\S+): .* → (\{.*\})$/.exec(line)!;
  return { id: id!, result: JSON.parse(json!) };
}

const decision = (value: (req: StepRequest) => { value: number; id: string }) => (req: StepRequest) => {
  const v = value(req);
  return call("submit_decision", {
    category: "bug", state: "ready-for-agent", severity: "s2", component: "export", owner: "@reports-team",
    confidence: { severity: 0.85, component: 0.9, owner: 0.8 },
    impact: { summary: "Error rate rose after v1.4.0", metrics: [{ name: "export.error_rate.current_mean", value: v.value, unit: "ratio", query_id: v.id, field: "/current_mean" }] },
    evidence: ["repro capsule fails 3/3"], rationale: "Empty input reaches rows[0].total.",
  });
};

const triageScript = () =>
  new PhaseScriptAdapter({
    dedupe: [call("submit_dedupe", { verdicts: [{ issue_id: "7", verdict: "different", evidence: [] }] })],
    reproduce: [
      call("code_view", { path: "src/report.js" }),
      call("code_create", { path: "src/fix.js", content: "x" }),
      call("code_create", { path: ".harness/capsules/42/repro.sh", content: REPRO }),
      call("submit_repro", { reproduced: true, command: "sh .harness/capsules/42/repro.sh", files: [".harness/capsules/42/repro.sh"], expected_signature: "Cannot read properties of undefined", notes: "summarize([])" }),
    ],
    observe: [
      call("obs_metrics_query", { metric: "export.error_rate" }),
      call("obs_changes", { from: "2026-12-01T09:00:00Z", to: "2026-12-01T11:00:00Z" }),
      call("submit_observation", { summary: "Error rate stepped up at 10:00.", onset: "2026-12-01T10:00:00Z", candidate_changes: ["deploy v1.4.0"] }),
    ],
    root_cause: [call("submit_root_cause", { hypotheses: [{ summary: "rows[0] read without an empty check", locations: ["src/report.js:2"], mechanism: "rows[0] is undefined for []", prediction: "summarize([]) throws", confidence: 0.9, evidence: ["capsule"] }] })],
    classify: [
      decision((req) => ({ value: 0.25, id: recordedQuery(req, "export.error_rate").id })),
      decision((req) => {
        const r = recordedQuery(req, "export.error_rate");
        return { value: r.result["current_mean"]!, id: r.id };
      }),
    ],
  });

const hourly = (f: (h: number) => number) => Array.from({ length: 9 }, (_, i) => ({ t: `2026-12-01T${String(6 + i).padStart(2, "0")}:00:00Z`, v: f(6 + i) }));

export const triage: Scenario = {
  harness: "triage",
  injectableEffects: true,
  setup(dir) {
    writeTree(dir, {
      "src/report.js": "export function summarize(rows) {\n  return { total: rows[0].total, count: rows.length };\n}\n",
      "src/cli.js": 'import { summarize } from "./report.js";\nexport function main(rows) {\n  return summarize(rows);\n}\n',
      CODEOWNERS: "* @core\n/src/report.js @reports-team\n",
    });
    gitInit(dir);
    writeFileSync(join(dir, "tracker.json"), JSON.stringify({ issues: [ISSUE, { id: "7", title: "Dark mode toggle broken", body: "The toggle does nothing.", labels: ["bug"], state: "open" }], comments: [] }));
    writeFileSync(
      join(dir, "obs.json"),
      JSON.stringify({
        metrics: { "export.error_rate": hourly((h) => (h >= 10 ? 0.2 : 0.01)) },
        logs: [],
        changes: [{ t: "2026-12-01T09:58:00Z", kind: "deploy", ref: "v1.4.0", service: "export" }],
      }),
    );
  },
  run(dir, plan, counter) {
    const c = counterFor(plan, counter);
    return runTriageAgent({ repo: dir, issue: ISSUE, tracker: new CrashingTracker(join(dir, "tracker.json"), c), sandbox: new CrashingSandbox(dir, c), observabilityFixture: join(dir, "obs.json"), models, adapter: triageScript(), runId: "durable-triage", ...appends(plan) });
  },
  effects(dir) {
    const capsule = join(dir, ".harness/capsules/42");
    return {
      tracker: JSON.parse(readFileSync(join(dir, "tracker.json"), "utf8")),
      capsule: existsSync(capsule) ? Object.fromEntries(readdirSync(capsule).sort().map((f) => [f, readFileSync(join(capsule, f), "utf8")])) : null,
      source_untouched: readFileSync(join(dir, "src/report.js"), "utf8"),
    };
  },
};

/* --------------------------------- research -------------------------------- */

const corpus = new FixtureSources([
  { url: "https://www.rfc-editor.org/rfc/rfc9114", title: "RFC 9114: HTTP/3", type: "primary", publisher: "IETF", text: "This document defines HTTP/3. RFC 9114 was published in June 2022 as a Proposed Standard." },
  { url: "https://example.org/quic-explained", title: "QUIC explained", type: "secondary", text: "HTTP/3 uses QUIC as its transport protocol. QUIC runs over UDP rather than TCP." },
]);
const QUESTION = "When was HTTP/3 standardized and what does it run on?";
const researchScript = () =>
  new PhaseScriptAdapter({
    scope: [call("submit_scope", { tier: "comparison", assumptions: [], boundaries: [] })],
    plan: [call("submit_plan", { sub_questions: [{ id: "s1", question: "When?", boundaries: "-", angle: "standards" }, { id: "s2", question: "Transport?", boundaries: "-", angle: "explainers" }] })],
    "research.w1.s1": [
      call("web_fetch", { url: "https://www.rfc-editor.org/rfc/rfc9114" }),
      call("submit_findings", { findings: [{ text: "RFC 9114, June 2022.", evidence: [{ url: "https://www.rfc-editor.org/rfc/rfc9114", quote: "RFC 9114 was published in June 2022" }], confidence: 0.9 }, { text: "fabricated", evidence: [{ url: "https://www.rfc-editor.org/rfc/rfc9114", quote: "HTTP/3 is 900% faster" }], confidence: 0.2 }], leads: [], dead_ends: [] }),
    ],
    "research.w1.s2": [
      call("web_fetch", { url: "https://example.org/quic-explained" }),
      call("submit_findings", { findings: [{ text: "QUIC over UDP.", evidence: [{ url: "https://example.org/quic-explained", quote: "QUIC runs over UDP rather than TCP." }], confidence: 0.8 }], leads: [], dead_ends: [] }),
    ],
    write: [
      call("submit_report", { report: "Standardized in June 2022 [c1]. Runs on QUIC [c9].", open_questions: [] }),
      call("submit_report", { report: "HTTP/3 was standardized in June 2022 [c1].\n\nIt runs on QUIC over UDP [c2].", open_questions: [] }),
    ],
  });

export const research: Scenario = {
  harness: "research",
  injectableEffects: false,
  setup() {},
  run: (dir, plan) => runResearchAgent({ workdir: dir, question: QUESTION, sources: corpus, models, adapter: researchScript(), runId: "durable-research", today: "2026-12-07", ...appends(plan) }),
  effects(dir) {
    const p = join(dir, ".harness/runs/durable-research/case.json");
    const c = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as { report?: string; claims?: unknown[] }) : {};
    return { report: c.report ?? null, claims: c.claims ?? null };
  },
};

/* ---------------------------------- multi ---------------------------------- */

const TASKS: Task[] = [
  { id: "t1", title: "multiply", objective: "Add multiply(a, b) in src/ops.js.", depends_on: [], acceptance_command: "grep -q 'multiply' src/ops.js", area: ["src/ops.js"], do_not_modify: [], mechanical: false },
  { id: "t2", title: "square", objective: "Add square(x) in src/square.js using multiply.", depends_on: ["t1"], acceptance_command: "grep -q 'multiply(x, x)' src/square.js", area: ["src/square.js"], do_not_modify: ["src/ops.js"], mechanical: false },
];
const feature = (s: string) => call("submit_intake", { task_type: "feature", summary: s, requirements: [s], mentioned_files: [], difficulty: "low", intent: s, assumptions: [] });
const located = (p: string) => call("submit_localization", { hypotheses: [{ summary: "new file", locations: [{ path: p }], confidence: 0.9 }], related_tests: [] });
const child = (files: Record<string, string>) =>
  new PhaseScriptAdapter({
    intake: [feature("helper")],
    localize: [located(Object.keys(files)[0]!)],
    implement: [...Object.entries(files).map(([path, content]) => call("code_create", { path, content })), call("submit_implementation", { summary: "done" })],
  });

class MultiRouter implements ModelAdapter {
  readonly provider = "scripted";
  private readonly parent = new PhaseScriptAdapter({
    decompose: [call("submit_dag", { tasks: TASKS, global_acceptance: "test -f src/ops.js && ! test -f src/extra.js", assumptions: [] })],
    "supervise.t2.1": [call("submit_supervision", { action: "retry", reason: "scope creep", revised_objective: "Add square(x) in src/square.js only." })],
  });
  private readonly children: Record<string, PhaseScriptAdapter> = {
    "t1 attempt:1": child({ "src/ops.js": "export const multiply = (a, b) => a * b;\n" }),
    "t2 attempt:1": child({ "src/square.js": 'import { multiply } from "./ops.js";\nexport const square = (x) => multiply(x, x);\n', "src/extra.js": "export const creep = true;\n" }),
    "t2 attempt:2": child({ "src/square.js": 'import { multiply } from "./ops.js";\nexport const square = (x) => multiply(x, x);\n' }),
  };
  async step(req: StepRequest): Promise<StepResult> {
    const m = /\[task:(\S+ attempt:\d+)\]/.exec(firstUserText(req));
    return (m ? this.children[m[1]!]! : this.parent).step(req);
  }
}

export const multi: Scenario = {
  harness: "multi",
  injectableEffects: false,
  setup(dir) {
    writeTree(dir, { "README.md": "fixture\n" });
    gitInit(dir);
  },
  run: (dir, plan) => runMultiAgent({ repo: dir, goal: "Add multiply() and square().", models, adapter: new MultiRouter(), taskProfile: "fast", runId: "durable-multi", ...appends(plan) }),
  effects(dir) {
    const branch = "hk/durable-multi/integration";
    return {
      tree: git(dir, ["rev-parse", `${branch}^{tree}`]),
      files: git(dir, ["ls-tree", "-r", "--name-only", branch]),
      // First-parent order is deterministic; full-log order is not when commits share a timestamp second.
      merges: git(dir, ["log", "--first-parent", "--format=%s", branch]),
      subjects: (git(dir, ["log", "--format=%s", branch]) ?? "").split("\n").sort(),
      main_untouched: git(dir, ["rev-parse", "main^{tree}"]),
    };
  },
};

export const SCENARIOS: Record<string, Scenario> = { coding, triage, research, multi };

/** Keys whose numeric values are wall-clock timings: they differ between identical runs. */
const TIMING_KEY = /(?:At|_at|Ms|_ms|^ms$|duration|elapsed|latency)$/i;

/** Replace volatile parts structurally: commit hashes and run dirs inside strings, timings by key. */
function scrub(v: unknown, key = ""): unknown {
  if (typeof v === "string") return v.replace(/\b(?:[0-9a-f]{64}|[0-9a-f]{7,40})\b/g, "<sha>").replace(/\/[^"\s]*\/hk-eval-durable-[^/"\s]+/g, "<dir>");
  if (typeof v === "number") return TIMING_KEY.test(key) ? 0 : v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
  return v;
}

/** Journal events with volatile parts (timestamps, timings, commit hashes, run dirs) removed. */
export function normalizedTrajectory(journal: string): string {
  const events = new FileJournalStore(journal).load();
  return hash(events.map((e) => ({ type: e.type, data: scrub(e.data) })));
}
