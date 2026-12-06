import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelAdapter, StepRequest, StepResult } from "../src/core/types.ts";
import { PhaseScriptAdapter, turn } from "../src/harnesses/common.ts";
import { globMatch, runMultiAgent, validateDag, type Task } from "../src/harnesses/multi/index.ts";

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
  assert.match(validateDag([{ ...TASKS[0]!, depends_on: ["t2"] }, { ...TASKS[1]! }]) ?? "", /cycle/);
  assert.ok(globMatch("src/**/*.js", "src/a/b.js") && !globMatch("src/*.js", "src/a/b.js"));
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
