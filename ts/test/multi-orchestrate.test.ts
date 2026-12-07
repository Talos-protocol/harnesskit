import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Event, ModelAdapter, StepRequest, StepResult } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { renderPlan, validatePlan } from "../src/orchestrate/index.ts";
import { planOf, runMultiAgent, taskPlan, validateDag, type Task } from "../src/recipes/multi/index.ts";

/**
 * Multi on orchestrate: the task DAG is an orchestrate plan (one `task` node
 * per task, `owns` = area), validated with `validatePlan` and run with
 * `executePlan`; the case file holds the plan and its node states.
 */

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "hk-multi-orch-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "test/base.test.js"), 'import { test } from "node:test";\ntest("base", () => {});\n');
  execSync("git init -q -b main && git config user.email t@t && git config user.name t && git add -A && git commit -q -m init", { cwd: dir });
  return dir;
}

const T = (body: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\n${body}\n`;
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  title: id,
  objective: `Add ${id}() in src/${id}.js with a test.`,
  depends_on: [],
  acceptance_command: `node --test test/${id}.test.js`,
  area: [`src/${id}.js`, `test/${id}.test.js`],
  do_not_modify: ["package.json"],
  mechanical: false,
  ...over,
});

/** A child coding run that writes `src/<id>.js` (plus `extra` files) and its test. */
function child(id: string, body: string, testBody: string, extra: Record<string, string> = {}) {
  return new PhaseScriptAdapter({
    intake: [turn.call("i", "submit_intake", { task_type: "feature", summary: `add ${id}`, requirements: [`add ${id}`], mentioned_files: [], difficulty: "low", intent: `add ${id}`, assumptions: [] })],
    localize: [turn.call("l", "submit_localization", { hypotheses: [{ summary: "new file", locations: [{ path: `src/${id}.js` }], confidence: 0.9 }], related_tests: [] })],
    implement: [
      turn.call("a", "code_create", { path: `src/${id}.js`, content: body }),
      turn.call("b", "code_create", { path: `test/${id}.test.js`, content: T(testBody) }),
      ...Object.entries(extra).map(([path, content], i) => turn.call(`x${i}`, "code_create", { path, content })),
      turn.call("c", "submit_implementation", { summary: `${id}()` }),
    ],
  });
}

/** Routes child requests by their `[task:<id> attempt:<n>]` tag; everything else goes to the parent script. */
function router(parent: PhaseScriptAdapter, children: Record<string, () => ModelAdapter>): ModelAdapter & { started: string[] } {
  const live = new Map<string, ModelAdapter>();
  const started: string[] = [];
  return {
    provider: "scripted",
    started,
    async step(req: StepRequest): Promise<StepResult> {
      const first = req.messages[0]?.parts.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "";
      const m = /\[task:(\S+ attempt:\d+)\]/.exec(first);
      if (!m) return parent.step(req);
      if (!live.has(m[1]!)) {
        started.push(m[1]!);
        live.set(m[1]!, children[m[1]!]!());
      }
      return live.get(m[1]!)!.step(req);
    },
  };
}

const events = (runDir: string) => new FileJournalStore(join(runDir, "journal.jsonl")).load();
const verdicts = (es: Event[]) => es.filter((e) => e.type === "verify.result").map((e) => [e.data["gate"], e.data["pass"]] as [string, boolean]);

test("taskPlan: one task node per task, owns = area, dependencies as typed inputs", () => {
  const tasks = [task("a"), task("b", { mechanical: true, budget: { deadlineMs: 600_000 } }), task("c", { depends_on: ["a", "b"] })];
  const { plan, catalog } = taskPlan(tasks, { id: "p", goal: "g" });
  assert.deepEqual(validatePlan(plan, catalog), []);
  assert.deepEqual(
    plan.nodes.map((n) => [n.id, n.kind, n.inputs, n.owns, n.role]),
    [
      ["a", "task", {}, ["src/a.js", "test/a.test.js"], "main"],
      ["b", "task", {}, ["src/b.js", "test/b.test.js"], "worker"],
      ["c", "task", { a: "a.merged", b: "b.merged" }, ["src/c.js", "test/c.test.js"], "main"],
    ],
  );
  assert.deepEqual(plan.nodes[1]!.budget, { deadlineMs: 600_000 });
  assert.deepEqual(plan.terminals, ["c"]);
});

test("validateDag: references, cycles and ownership come back together, in task words", () => {
  const msg = validateDag([task("a", { depends_on: ["ghost"] }), task("b", { depends_on: ["c"] }), task("c", { depends_on: ["b"] }), task("d", { area: ["src/a.js"] })]) ?? "";
  assert.match(msg, /^the task DAG has 3 problems:/);
  assert.match(msg, /task a depends on unknown task ghost/);
  assert.match(msg, /dependency cycle: b -> c -> b/);
  assert.match(msg, /ownership conflict: tasks a and d .*"src\/a\.js"/);
  assert.match(validateDag([task("1a")]) ?? "", /id must be 1-64 letters, digits, '-' or '_', starting with a letter/, "ids are plan node ids too");
  assert.match(validateDag([task("a", { budget: { maxSteps: 0 } })]) ?? "", /task a budget maxSteps must be a positive integer/);
});

test("multi on orchestrate: independent tasks run concurrently, every gate is recorded, the plan renders from the case file", async () => {
  const dir = repo();
  const tasks = [task("a"), task("b"), task("c", { depends_on: ["a", "b"], objective: "Add c() = a() + b() in src/c.js with a test." })];
  const already = task("z", { acceptance_command: "node --test test/base.test.js" });
  const parent = new PhaseScriptAdapter({
    decompose: [
      turn.call("d1", "submit_dag", { tasks: [...tasks, already], global_acceptance: "node --test", assumptions: [] }), // z's check already passes
      turn.call("d2", "submit_dag", { tasks, global_acceptance: "node --test", assumptions: [] }),
    ],
  });
  const adapter = router(parent, {
    "a attempt:1": () => child("a", "export const a = () => 1;\n", 'import { a } from "../src/a.js";\ntest("a", () => assert.equal(a(), 1));'),
    "b attempt:1": () => child("b", "export const b = () => 2;\n", 'import { b } from "../src/b.js";\ntest("b", () => assert.equal(b(), 2));'),
    "c attempt:1": () => child("c", 'import { a } from "./a.js";\nimport { b } from "./b.js";\nexport const c = () => a() + b();\n', 'import { c } from "../src/c.js";\ntest("c", () => assert.equal(c(), 3));'),
  });
  const out = await runMultiAgent({ repo: dir, goal: "a, b and c", models: { main: "scripted:test" }, adapter, taskProfile: "fast", runId: "o1", concurrency: 2 });
  assert.equal(out.outcome, "success", out.reason);
  assert.deepEqual([...out.case.merged!].sort(), ["a", "b", "c"]);
  assert.equal(out.case.merged![2], "c", "c merges after both of its dependencies");

  const es = events(out.runDir);
  const v = verdicts(es);
  assert.deepEqual(v.slice(0, 3), [["dag.valid", true], ["dag.acceptance-red", false], ["dag.valid", true]]);
  for (const gate of ["dag.acceptance-red", "task.scope", "task.acceptance", "merge", "acceptance.global"]) assert.ok(v.some(([g, p]) => g === gate && p), `${gate} passed`);
  assert.ok(es.some((e) => e.type === "activity.started" && e.data["name"] === "orchestrate.unit"), "units are orchestrate activities");

  const view = planOf(out.case)!;
  assert.deepEqual(Object.values(view.state.nodes).map((n) => n.status), ["done", "done", "done"]);
  const a = view.state.nodes["a"]!;
  const b = view.state.nodes["b"]!;
  assert.ok(a.startedAtMs! < b.startedAtMs! + b.durationMs! && b.startedAtMs! < a.startedAtMs! + a.durationMs!, "a and b overlapped");
  const text = renderPlan(view.plan, view.state, { catalog: view.catalog });
  assert.match(text, /succeeded · 3\/3/);
  assert.match(text, /✔ .*c .*task/);
  rmSync(dir, { recursive: true, force: true });
});

test("multi on orchestrate: a dropped task drops its dependents; a sibling already running still merges", async () => {
  const dir = repo();
  const tasks = [task("a"), task("b"), task("d", { depends_on: ["a"] })];
  const parent = new PhaseScriptAdapter({
    decompose: [turn.call("d1", "submit_dag", { tasks, global_acceptance: "node --test", assumptions: [] })],
    "supervise.a.1": [turn.call("s", "submit_supervision", { action: "drop", reason: "a cannot stay in its area", revised_objective: "" })],
  });
  const adapter = router(parent, {
    "a attempt:1": () => child("a", "export const a = () => 1;\n", 'import { a } from "../src/a.js";\ntest("a", () => assert.equal(a(), 1));', { "src/shared.js": "export const x = 1;\n" }),
    "b attempt:1": () => child("b", "export const b = () => 2;\n", 'import { b } from "../src/b.js";\ntest("b", () => assert.equal(b(), 2));'),
  });
  const out = await runMultiAgent({ repo: dir, goal: "a, b and d", models: { main: "scripted:test" }, adapter, taskProfile: "fast", runId: "o2", concurrency: 2 });
  assert.equal(out.outcome, "failed");
  assert.equal(out.reason, "dropped: a (a cannot stay in its area); d (dependency a was dropped)");
  assert.deepEqual(out.case.merged, ["b"]);
  assert.ok(!adapter.started.some((s) => s.startsWith("d ")), "d never ran");
  const v = verdicts(events(out.runDir));
  assert.ok(v.some(([g, p]) => g === "task.scope" && !p), "a's scope violation is a task.scope verdict");

  const view = planOf(out.case)!;
  assert.deepEqual(Object.fromEntries(Object.entries(view.state.nodes).map(([id, n]) => [id, n.status])), { a: "failed", b: "done", d: "skipped" });
  assert.match(view.state.nodes["a"]!.error ?? "", /scope violations: src\/shared\.js is outside the task area/);
  assert.match(renderPlan(view.plan, view.state), /failed · 1\/3/);
  rmSync(dir, { recursive: true, force: true });
});

test("multi on orchestrate: crash at each orchestrate unit boundary and resume to the same merges", async () => {
  const tasks = [task("a"), task("b", { depends_on: ["a"], objective: "Add b() = a() + 1 in src/b.js with a test." })];
  const scripts = () =>
    router(new PhaseScriptAdapter({ decompose: [turn.call("d1", "submit_dag", { tasks, global_acceptance: "node --test", assumptions: [] })] }), {
      "a attempt:1": () => child("a", "export const a = () => 1;\n", 'import { a } from "../src/a.js";\ntest("a", () => assert.equal(a(), 1));'),
      "b attempt:1": () => child("b", 'import { a } from "./a.js";\nexport const b = () => a() + 1;\n', 'import { b } from "../src/b.js";\ntest("b", () => assert.equal(b(), 2));'),
    });
  const opts = { goal: "a then b", models: { main: "scripted:test" }, taskProfile: "fast" as const, runId: "o3" };
  const ref = repo();
  const golden = await runMultiAgent({ ...opts, repo: ref, adapter: scripts() });
  assert.equal(golden.outcome, "success", golden.reason);
  const es = events(golden.runDir);
  rmSync(ref, { recursive: true, force: true });
  // Appends counted from 1: crash right after a unit starts, right after it completes, and on the journal writes that follow.
  const crashes = es.flatMap((e, i) => (e.data["name"] === "orchestrate.unit" ? [i + 1, i + 2, i + 3] : []));
  assert.equal(crashes.length, 6);
  for (const n of crashes) {
    const dir = repo();
    assert.equal((await runMultiAgent({ ...opts, repo: dir, adapter: scripts(), crashAfterAppends: n })).outcome, "crashed", `crash at ${n}`);
    const out = await runMultiAgent({ ...opts, repo: dir, adapter: scripts() });
    assert.equal(out.outcome, "success", `resume after crash at ${n}: ${out.reason}`);
    assert.deepEqual(out.case.merged, ["a", "b"]);
    assert.deepEqual(Object.values(planOf(out.case)!.state.nodes).map((s) => s.status), ["done", "done"]);
    const merges = execSync("git log --merges --format=%s hk/o3/integration", { cwd: dir, encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(merges, ["merge: b b", "merge: a a"], `one merge per task after crash at ${n}`);
    rmSync(dir, { recursive: true, force: true });
  }
});
