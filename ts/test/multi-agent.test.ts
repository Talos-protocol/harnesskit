import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hash } from "../src/core/jcs.ts";
import type { Event, ModelAdapter, StepRequest, StepResult } from "../src/core/types.ts";
import { PhaseScriptAdapter, turn } from "../src/harnesses/common.ts";
import { dagProblems, globMatch, globsOverlap, runMultiAgent, taskRoute, validateDag, type Task } from "../src/harnesses/multi/index.ts";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "hk-multi-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "test/base.test.js"), 'import { test } from "node:test";\ntest("base", () => {});\n');
  execSync("git init -q -b main && git config user.email t@t && git config user.name t && git add -A && git commit -q -m init", { cwd: dir });
  return dir;
}

const T = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const feature = (summary: string) =>
  turn.call("i", "submit_intake", { task_type: "feature", summary, requirements: [summary], mentioned_files: [], difficulty: "low", intent: summary, assumptions: [] });
const located = (path: string) => turn.call("l", "submit_localization", { hypotheses: [{ summary: "new file", locations: [{ path }], confidence: 0.9 }], related_tests: [] });

const children: Record<string, PhaseScriptAdapter> = {
  "t1 attempt:1": new PhaseScriptAdapter({
    intake: [feature("add multiply()")],
    localize: [located("src/ops.js")],
    implement: [
      turn.call("a", "code_create", { path: "src/ops.js", content: "export const multiply = (a, b) => a * b;\n" }),
      turn.call("b", "code_create", { path: "test/ops.test.js", content: T('import { multiply } from "../src/ops.js";\ntest("multiply", () => assert.equal(multiply(3, 4), 12));') }),
      turn.call("c", "submit_implementation", { summary: "multiply()" }),
    ],
  }),
  "t2 attempt:1": new PhaseScriptAdapter({
    intake: [feature("add square()")],
    localize: [located("src/square.js")],
    implement: [
      turn.call("a", "code_create", { path: "src/square.js", content: 'import { multiply } from "./ops.js";\nexport const square = (x) => multiply(x, x);\n' }),
      turn.call("b", "code_create", { path: "test/square.test.js", content: T('import { square } from "../src/square.js";\ntest("square", () => assert.equal(square(5), 25));') }),
      turn.call("x", "code_create", { path: "src/extra.js", content: "export const scope_creep = true;\n" }), // outside the task area
      turn.call("c", "submit_implementation", { summary: "square() (claims it only touched square.js)" }),
    ],
  }),
  "t2 attempt:2": new PhaseScriptAdapter({
    intake: [feature("add square()")],
    localize: [located("src/square.js")],
    implement: [
      turn.call("a", "code_create", { path: "src/square.js", content: 'import { multiply } from "./ops.js";\nexport const square = (x) => multiply(x, x);\n' }),
      turn.call("b", "code_create", { path: "test/square.test.js", content: T('import { square } from "../src/square.js";\ntest("square", () => assert.equal(square(5), 25));') }),
      turn.call("c", "submit_implementation", { summary: "square() only" }),
    ],
  }),
};

const TASKS: Task[] = [
  { id: "t1", title: "multiply", objective: "Add multiply(a, b) in src/ops.js with a test.", depends_on: [], acceptance_command: "node --test test/ops.test.js", area: ["src/ops.js", "test/ops.test.js"], do_not_modify: ["package.json"], mechanical: false },
  { id: "t2", title: "square", objective: "Add square(x) in src/square.js using multiply, with a test.", depends_on: ["t1"], acceptance_command: "node --test test/square.test.js", area: ["src/square.js", "test/square.test.js"], do_not_modify: ["src/ops.js"], mechanical: false },
];

class Router implements ModelAdapter {
  readonly provider = "scripted";
  private readonly parent = new PhaseScriptAdapter({
    decompose: [turn.call("d", "submit_dag", { tasks: TASKS, global_acceptance: "node --test", assumptions: ["square builds on multiply"] })],
    "supervise.t2.1": [turn.call("s", "submit_supervision", { action: "retry", reason: "wrote src/extra.js outside its area", revised_objective: "Add square(x) in src/square.js using multiply, with a test. Touch no other files." })],
  });
  async step(req: StepRequest): Promise<StepResult> {
    const first = req.messages[0]?.parts.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "";
    const m = /\[task:(\S+ attempt:\d+)\]/.exec(first);
    return (m ? children[m[1]!]! : this.parent).step(req);
  }
}

test("DAG validation and glob matching", () => {
  assert.equal(validateDag(TASKS), null);
  assert.match(validateDag([{ ...TASKS[0]!, depends_on: ["t2"] }, { ...TASKS[1]! }]) ?? "", /dependency cycle: t1 -> t2 -> t1/);
  assert.ok(globMatch("src/**/*.js", "src/a/b.js") && !globMatch("src/*.js", "src/a/b.js"));
  assert.ok(globMatch("src/[ab].js", "src/a.js") && !globMatch("src/[ab].js", "src/c.js"));
  assert.ok(globMatch("src/[!a].js", "src/b.js") && !globMatch("src/[!a].js", "src/a.js") && !globMatch("src[!a]b.js", "src/b.js"));
  assert.ok(globMatch("src/a+b(1).js", "src/a+b(1).js") && globMatch("src/[x.js", "src/[x.js"), "regex metacharacters and an unterminated class are literal");
});

const task = (id: string, over: Partial<Record<keyof Task, unknown>> = {}) =>
  ({ id, title: id, objective: "do it", depends_on: [], acceptance_command: "node --test", area: [`src/${id}.js`], do_not_modify: [], mechanical: false, ...over }) as Task;

test("validateDag: malformed plans get messages, never exceptions", () => {
  assert.match(validateDag([]) ?? "", /no tasks/);
  assert.match(validateDag(undefined) ?? "", /must be an array/);
  assert.match(validateDag([null]) ?? "", /tasks\[0\] must be an object/);
  assert.match(validateDag([task("")]) ?? "", /tasks\[0\] has an empty or missing id/);
  assert.match(validateDag([task("  ")]) ?? "", /empty or missing id/);
  assert.match(validateDag([task("a b")]) ?? "", /id must be/);
  assert.match(validateDag([task("x';rm -rf /;'")]) ?? "", /id must be/, "ids reach shell commands and branch names");
  assert.match(validateDag([task("t1", { area: "src/x.js" })]) ?? "", /task t1: area must be an array of path globs, got a string/);
  assert.match(validateDag([task("t1", { area: [""] })]) ?? "", /area entry "" is blank/);
  assert.match(validateDag([task("t1", { area: ["   "] })]) ?? "", /is blank/);
  assert.match(validateDag([task("t1", { area: ["/etc/passwd"] })]) ?? "", /is absolute/);
  assert.match(validateDag([task("t1", { area: ["src/../../x"] })]) ?? "", /leaves the repository/);
  assert.match(validateDag([task("t1", { area: [] })]) ?? "", /has no area/);
  assert.match(validateDag([task("t1", { area: [3] })]) ?? "", /non-string entries/);
  assert.match(validateDag([task("t1", { acceptance_command: undefined })]) ?? "", /acceptance_command is missing/);
  assert.match(validateDag([task("t1", { acceptance_command: " \n" })]) ?? "", /has no acceptance_command/);
  assert.match(validateDag([task("t1", { depends_on: undefined })]) ?? "", /depends_on must be an array/);
  assert.match(validateDag([task("t1", { do_not_modify: "x" })]) ?? "", /do_not_modify must be an array/);
  assert.match(validateDag([task("t1", { mechanical: "yes" })]) ?? "", /mechanical must be true or false/);
  assert.match(validateDag([task("t1", { objective: "" })]) ?? "", /has no objective/);
  assert.match(validateDag([task("t1", { title: 1 })]) ?? "", /title must be a string/);
});

test("validateDag: reports every problem at once, as a list for the planner", () => {
  const problems = dagProblems([task("t1", { area: "src" }), task("t1", { acceptance_command: "" }), task("", {})]);
  assert.equal(problems.length, 4, problems.join("\n"));
  const msg = validateDag([task("t1", { area: [] }), task("t2", { mechanical: 1 })])!;
  assert.match(msg, /^the task DAG has 2 problems:\n- task t1 has no area.*\n- task t2: mechanical/s);
});

test("validateDag: references and cycles", () => {
  assert.match(validateDag([task("T1"), task("t2", { depends_on: ["t1"] })]) ?? "", /unknown task t1 \(ids are case-sensitive; did you mean T1\?\)/);
  assert.match(validateDag([task("t1"), task("t1", { area: ["src/b.js"] })]) ?? "", /duplicate task id t1/);
  assert.match(validateDag([task("t1", { depends_on: ["t1"] })]) ?? "", /cycle: t1 -> t1/);
  const tail = [task("s"), task("a", { depends_on: ["s", "c"] }), task("b", { depends_on: ["a"] }), task("c", { depends_on: ["b"] })];
  assert.match(validateDag(tail) ?? "", /cycle: a -> c -> b -> a/);
  assert.equal(validateDag([task("t1"), task("t2", { depends_on: ["t1", "t1"] })]), null, "a repeated dependency is harmless");
});

test("validateDag: independent tasks may not own overlapping files", () => {
  assert.match(validateDag([task("a", { area: ["src/config.js"] }), task("b", { area: ["src/config.js", "src/b.js"] })]) ?? "", /ownership conflict: tasks a and b .*"src\/config\.js"/);
  assert.match(validateDag([task("a", { area: ["src/**"] }), task("b", { area: ["src/api/*.js"] })]) ?? "", /ownership conflict.*"src\/\*\*" vs "src\/api\/\*\.js"/);
  assert.match(validateDag([task("a", { area: ["./src/x.js"] }), task("b", { area: ["src/x.js"] })]) ?? "", /ownership conflict/);
  assert.equal(validateDag([task("x", { area: ["src/x/**"] }), task("y", { area: ["src/y/**"] })]), null);
  assert.equal(validateDag([task("t1", { area: ["src/ops.js"] }), task("t2", { depends_on: ["t1"], area: ["src/ops.js", "src/sq.js"] })]), null, "a dependency orders the writers");
  // Transitive ordering counts: c depends on a through b.
  assert.equal(validateDag([task("a", { area: ["src/a.js"] }), task("b", { depends_on: ["a"] }), task("c", { depends_on: ["b"], area: ["src/a.js"] })]), null);
  // Siblings of a diamond are unordered.
  assert.match(validateDag([task("base"), task("l", { depends_on: ["base"], area: ["src/*.js"] }), task("r", { depends_on: ["base"], area: ["src/r.js"] })]) ?? "", /tasks l and r/);
});

test("globsOverlap: exact for *, ?, ** and classes; conservative for negated classes", () => {
  const yes: [string, string][] = [
    ["src/a.js", "src/a.js"],
    ["src/**", "src/api/*.js"],
    ["**", "anything/at/all.txt"],
    ["src/*.js", "src/a.js"],
    ["src/a*.js", "src/*b.js"],
    ["**/*.test.js", "test/unit/a.test.js"],
    ["src/**/x.js", "src/x.js"],
    ["src/**/*.js", "**/api/*.js"],
    ["src/?.js", "src/[ab].js"],
    ["src/[a-c].js", "src/[b-d].js"],
    ["src/[!a].js", "src/[a].js"],
  ];
  const no: [string, string][] = [
    ["src/a.js", "src/b.js"],
    ["src/x/**", "src/y/**"],
    ["src/*.js", "src/a/b.js"],
    ["src/*.js", "src/*.ts"],
    ["src/**/*.ts", "src/**/*.js"],
    ["src/?.js", "src/ab.js"],
    ["src/[ab].js", "src/c.js"],
    ["src/[a-b].js", "src/[c-d].js"],
    ["test/**", "src/**"],
  ];
  for (const [a, b] of yes) assert.ok(globsOverlap(a, b) && globsOverlap(b, a), `${a} should overlap ${b}`);
  for (const [a, b] of no) assert.ok(!globsOverlap(a, b) && !globsOverlap(b, a), `${a} should not overlap ${b}`);
});

test("taskRoute: mechanical tasks use the worker model; others and unconfigured workers use main", () => {
  const main = new PhaseScriptAdapter({});
  const worker = new PhaseScriptAdapter({});
  const cfg = { models: { main: "m:main", worker: "m:worker" }, adapter: main, workerAdapter: worker };
  const r = taskRoute(cfg, { mechanical: true });
  assert.deepEqual([r.tier, r.models.main, r.models.reviewer, r.adapter === worker, r.reviewerAdapter === main], ["worker", "m:worker", "m:main", true, true]);
  assert.deepEqual([taskRoute(cfg, { mechanical: false }).tier, taskRoute(cfg, { mechanical: false }).models.main], ["main", "m:main"]);
  assert.equal(taskRoute({ models: { main: "m:main" }, adapter: main }, { mechanical: true }).models.main, "m:main", "no worker tier configured");
});

test("multi-agent: worktree per task, scope violation caught from git, retry, merge queue, acceptance", async () => {
  const dir = repo();
  const out = await runMultiAgent({ repo: dir, goal: "Add multiply() and square() helpers.", models: { main: "scripted:test" }, adapter: new Router(), taskProfile: "fast", runId: "m1" });
  assert.equal(out.outcome, "success", out.reason);
  assert.deepEqual(out.case.merged, ["t1", "t2"]);
  const t2a1 = out.case.runs!.find((r) => r.task === "t2" && r.attempt === 1)!;
  assert.deepEqual(t2a1.result.violations, ["src/extra.js is outside the task area"], "derived from git, not the agent's summary");
  const files = execSync(`git ls-tree -r --name-only ${out.integrationBranch}`, { cwd: dir, encoding: "utf8" });
  assert.match(files, /src\/square\.js/);
  assert.doesNotMatch(files, /extra\.js/, "rejected attempt never reached the integration branch");
  rmSync(dir, { recursive: true, force: true });
});

test("multi-agent: crash the supervisor mid-run and resume", async () => {
  for (const n of [6, 14, 22]) {
    const dir = repo();
    const opts = { repo: dir, goal: "Add multiply() and square() helpers.", models: { main: "scripted:test" }, taskProfile: "fast" as const, runId: "m2" };
    assert.equal((await runMultiAgent({ ...opts, adapter: new Router(), crashAfterAppends: n })).outcome, "crashed");
    const out = await runMultiAgent({ ...opts, adapter: new Router() });
    assert.equal(out.outcome, "success", `resume after crash at ${n}: ${out.reason}`);
    assert.deepEqual(out.case.merged, ["t1", "t2"]);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Records every request and echoes the requested model id back, as real adapters do. */
class Recording implements ModelAdapter {
  readonly provider = "scripted";
  readonly seen: StepRequest[] = [];
  private readonly inner: ModelAdapter;
  constructor(inner: ModelAdapter) {
    this.inner = inner;
  }
  async step(req: StepRequest): Promise<StepResult> {
    this.seen.push(structuredClone(req));
    return { ...(await this.inner.step(req)), model: req.model };
  }
}

test("multi-agent: mechanical tasks request the worker model in the child run", async () => {
  const dir = repo();
  const tasks: Task[] = [{ ...TASKS[0]!, mechanical: true }, TASKS[1]!];
  const parent = new PhaseScriptAdapter({ decompose: [turn.call("d", "submit_dag", { tasks, global_acceptance: "node --test", assumptions: [] })] });
  const routed: ModelAdapter = {
    provider: "scripted",
    step: (req) => {
      const m = /\[task:(\S+ attempt:\d+)\]/.exec(req.messages[0]?.parts.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "");
      // t2's first scripted attempt has scope creep; use its clean script here.
      return (m ? children[m[1] === "t2 attempt:1" ? "t2 attempt:2" : m[1]!]! : parent).step(req);
    },
  };
  const mainAdapter = new Recording(routed);
  const workerAdapter = new Recording(routed);
  const out = await runMultiAgent({ repo: dir, goal: "Add multiply() and square().", models: { main: "scripted:main", worker: "scripted:worker" }, adapter: mainAdapter, workerAdapter, taskProfile: "fast", runId: "m3" });
  assert.equal(out.outcome, "success", out.reason);

  // Per-task model choice is recorded in the case file and the parent journal.
  assert.deepEqual(out.case.runs!.map((r) => [r.task, r.result.tier, r.result.model]), [["t1", "worker", "scripted:worker"], ["t2", "main", "scripted:main"]]);
  const events = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Event);
  const parentEvents = events(join(out.runDir, "journal.jsonl"));
  assert.deepEqual(parentEvents.filter((e) => e.type === "agent.delegated").map((e) => [e.data["task"], e.data["tier"], e.data["model"]]), [["t1", "worker", "scripted:worker"], ["t2", "main", "scripted:main"]]);

  // model.request events carry the canonical request hash; resolve each one to
  // the request the adapters actually received and check which model it named.
  const child = (t: string) => events(join(dir, ".harness/worktrees/m3", `${t}-a1`, ".harness/runs", `m3.${t}.a1`, "journal.jsonl"));
  const byHash = new Map([...mainAdapter.seen, ...workerAdapter.seen].map((r) => [hash(r), r.model]));
  const requested = (t: string) => child(t).filter((e) => e.type === "model.request").map((e) => byHash.get(String(e.data["request_hash"])));
  const t1 = requested("t1");
  assert.ok(t1.length >= 3, "intake, localize and implement each made a request");
  assert.deepEqual([...new Set(t1)], ["scripted:worker"]);
  assert.deepEqual([...new Set(child("t1").filter((e) => e.type === "model.response").map((e) => e.data["model"]))], ["scripted:worker"]);
  assert.deepEqual([...new Set(requested("t2"))], ["scripted:main"]);
  assert.equal(workerAdapter.seen.length, t1.length, "the worker adapter served only the mechanical task");
  assert.ok(workerAdapter.seen.every((r) => r.model === "scripted:worker"));
  rmSync(dir, { recursive: true, force: true });
});
