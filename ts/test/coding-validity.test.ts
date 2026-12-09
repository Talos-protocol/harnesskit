import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/harnesses/common.ts";
import { runCodingAgent } from "../src/harnesses/coding/index.ts";

/*
 * The adaptive coding checks (doc 22): what blocks (no diff, regressions in tests that existed
 * before), what only lowers support (the model's own tests, broken tests, tests that prove
 * nothing), and the field-report failure this fixes: a right solution failed by its own wrong test.
 */

function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-validity-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "test/sub.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../src/math.js";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  execSync("git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

const TASK = "add(2, 3) returns -1 instead of 5. Fix it.";
const models = { main: "scripted:test" };
const ADD_OLD = "export function add(a, b) {\n  return a - b;";
const FIXED = "export function add(a, b) {\n  return a + b;";
const testFile = (expected: string, name = "add") => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { ${name} } from "../src/math.js";\ntest("add returns the sum", () => assert.equal(${name}(2, 3), ${expected}));\n`;
const submit = (id: string) => turn.call(id, "submit_solution", { summary: "add returns the sum", requirements: [{ requirement: "add(2, 3) is 5", test: "add returns the sum" }], test_files: ["test/add.test.js"], command: "node --test test/add.test.js" });
const verdicts = (repo: string, run: string) =>
  new FileJournalStore(join(repo, ".harness/runs", run, "journal.jsonl"))
    .load()
    .filter((e) => e.type === "verify.result")
    .map((e) => e.data);

test("a right fix with a wrong model-written test is submitted as unverified, not failed (field report 4.3)", async () => {
  const repo = fixtureRepo();
  const feedback: string[] = [];
  const seen = (req: StepRequest) => feedback.push(JSON.stringify(req.messages.at(-1)));
  const adapter = new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: "test/add.test.js", content: testFile("6") }), // the test's expectation is wrong
      turn.call("e", "code_edit", { path: "src/math.js", old: ADD_OLD, new: FIXED }), // the code is right
      submit("s1"),
      (req) => (seen(req), submit("s2")),
      (req) => (seen(req), submit("s3")),
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "wrong-test", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \+ b;/);
  assert.equal(out.case.solution?.support, "unverified");
  assert.match(feedback[0]!, /Your tests fail: an assertion failed/);
  assert.match(feedback[0]!, /advisory/);
  assert.match(feedback[1]!, /disagreed twice/, "the second same-kind rejection escalates to a different action");
  const v = verdicts(repo, "wrong-test");
  assert.deepEqual(
    v.filter((d) => d["gate"] === "solution.tests").map((d) => [d["pass"], d["kind"], d["failure"]]),
    [
      [false, "model_tests_fail", "assertion"],
      [false, "model_tests_fail", "assertion"],
      [false, "model_tests_fail", "assertion"],
    ],
  );
  assert.ok(v.some((d) => d["gate"] === "best_attempt"));
  // Finalize: the full suite fails only in the run's own test file, which does not fail the run.
  const fin = v.find((d) => d["gate"] === "finalize.tests")!;
  assert.deepEqual([fin["pass"], fin["kind"], fin["hard"]], [false, "new_tests_fail", false]);
  rmSync(repo, { recursive: true, force: true });
});

test("a regression in a test that existed before the run blocks: the run fails when every attempt has it", async () => {
  const repo = fixtureRepo();
  const breakSub = turn.call("b", "code_edit", { path: "src/math.js", old: "export function sub(a, b) {\n  return a - b;", new: "export function sub(a, b) {\n  return a + b;" });
  const adapter = new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: "test/add.test.js", content: testFile("5") }),
      turn.call("e", "code_edit", { path: "src/math.js", old: ADD_OLD, new: FIXED }),
      breakSub,
      ...["s1", "s2", "s3", "s4"].map(submit),
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "regression", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "failed");
  const suite = verdicts(repo, "regression").filter((d) => d["gate"] === "solution.suite");
  assert.equal(suite.length, 4);
  assert.deepEqual([suite[0]!["kind"], suite[0]!["hard"]], ["regression", true]);
  rmSync(repo, { recursive: true, force: true });
});

test("a broken test (it imports a name that does not exist) is named as the test's fault", async () => {
  const repo = fixtureRepo();
  const feedback: string[] = [];
  const adapter = new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: "test/add.test.js", content: testFile("5", "plus") }),
      turn.call("e", "code_edit", { path: "src/math.js", old: ADD_OLD, new: FIXED }),
      submit("s1"),
      (req) => {
        feedback.push(JSON.stringify(req.messages.at(-1)));
        return turn.call("v2", "code_view", { path: "test/add.test.js" });
      },
      turn.call("f", "code_edit", { path: "test/add.test.js", old: "import { plus }", new: "import { add }" }),
      turn.call("f2", "code_view", { path: "test/add.test.js" }),
      turn.call("f3", "code_edit", { path: "test/add.test.js", old: "plus(2, 3)", new: "add(2, 3)" }),
      submit("s2"),
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "broken", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  const first = verdicts(repo, "broken").find((d) => d["gate"] === "solution.tests")!;
  assert.equal(first["kind"], "broken_test");
  assert.match(feedback[0]!, /Your test is broken, not the code/);
  assert.equal(out.case.solution?.support, "verified");
  rmSync(repo, { recursive: true, force: true });
});

test("tests that also pass on the original code prove nothing: accepted, support partial", async () => {
  const repo = fixtureRepo();
  const vacuous = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../src/math.js";\ntest("add returns the sum", () => assert.equal(sub(3, 3), 0));\n';
  const adapter = new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: "test/add.test.js", content: vacuous }),
      turn.call("e", "code_edit", { path: "src/math.js", old: ADD_OLD, new: FIXED }),
      submit("s1"),
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "vacuous", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.solution?.support, "partial");
  const v = verdicts(repo, "vacuous").find((d) => d["gate"] === "solution.validity")!;
  assert.deepEqual([v["kind"], v["status"], v["original_exit"]], ["vacuous_tests", "inconclusive", 0]);
  rmSync(repo, { recursive: true, force: true });
});

test("a test command that cannot run is inconclusive, not a failure of the work", async () => {
  const repo = fixtureRepo();
  const adapter = new PhaseScriptAdapter({
    solve: [
      turn.call("v", "code_view", { path: "src/math.js" }),
      turn.call("t", "code_create", { path: "test/add.test.js", content: testFile("5") }),
      turn.call("e", "code_edit", { path: "src/math.js", old: ADD_OLD, new: FIXED }),
      turn.call("s", "submit_solution", { summary: "x", requirements: [{ requirement: "sum", test: "add returns the sum" }], test_files: ["test/add.test.js"], command: "no-such-runner test/add.test.js" }),
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "cannot-run", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  const t = verdicts(repo, "cannot-run").find((d) => d["gate"] === "solution.tests")!;
  assert.deepEqual([t["kind"], t["status"]], ["command_error", "inconclusive"]);
  assert.equal(out.case.solution?.support, "partial");
  rmSync(repo, { recursive: true, force: true });
});
