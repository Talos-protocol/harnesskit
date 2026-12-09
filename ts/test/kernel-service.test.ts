import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Crash } from "../src/durable/context.ts";
import { HarnessSession, RequestConflict } from "../src/kernel/index.ts";
import { codingHarness, type CodingInput } from "../src/recipes/coding/index.ts";

/*
 * Service mode: an external agent drives the Coding Agent recipe through
 * HarnessSession directly, with no model loop of ours. It edits files with
 * its own tools (plain fs writes here), calls our tools with request ids,
 * and submits each phase's output.
 */

function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-service-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }, null, 2));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "test/sub.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../src/math.js";\ntest("sub", () => assert.equal(sub(5, 3), 2));\n');
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init", { cwd: dir });
  execSync("git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

const ADD_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add returns the sum", () => assert.equal(add(2, 3), 5));\n';
const INPUT: CodingInput = { task: "add(2, 3) returns -1 instead of 5. Fix it.", maxVerifyAttempts: 5 };
const INTAKE = {
  task_type: "bugfix",
  summary: "add() subtracts instead of adding",
  requirements: ["add(a, b) returns a + b"],
  mentioned_files: ["src/math.js"],
  difficulty: "low",
  intent: "add() returns the arithmetic sum of its arguments",
  assumptions: [],
};
const LOCALIZATION = { hypotheses: [{ summary: "add() uses -", locations: [{ path: "src/math.js", symbol: "add", lines: "1-3" }], confidence: 0.9 }], related_tests: ["test/add.test.js"] };

const open = (repo: string, extra: Partial<Parameters<typeof HarnessSession.open<CodingInput, any, any>>[1]> = {}) =>
  HarnessSession.open(codingHarness, { repo, runId: "svc", redaction: false, ...extra });
const journalLength = (s: HarnessSession) => s.events().length;
const counterLines = (repo: string) => (existsSync(join(repo, ".harness/counter")) ? readFileSync(join(repo, ".harness/counter"), "utf8").trim().split("\n").length : 0);

test("service mode: an external agent drives the coding recipe through HarnessSession", async () => {
  const repo = fixtureRepo();
  let s = await open(repo, { input: INPUT });
  assert.equal(s.driver, "service");
  assert.equal(s.currentPhase()?.id, "intake", "bootstrap ran in open(); the first agent phase is intake");
  assert.equal(s.status().case.commands?.test, "npm test");

  // Intake is read-only: our write tools are not available, and the denial is journaled.
  assert.deepEqual(s.toolsFor().map((t) => t.name), ["code_list", "code_search", "code_view", "code_index"]);
  const deniedEdit = await s.callTool("code_edit", { path: "src/math.js", old: "-", new: "+" }, { requestId: "i-edit" });
  assert.equal(deniedEdit.is_error, true);
  assert.match(deniedEdit.content, /^Denied: code_edit is not available in the intake phase/);
  const search = await s.callTool("code_search", { query: "export function add" }, { requestId: "i-search" });
  assert.match(search.content, /src\/math\.js:1/);

  // Schema validation happens before any gate, and the attempt continues.
  const bad = await s.submit({ ...INTAKE, task_type: "bug" }, { requestId: "i-bad" });
  assert.equal(bad.status, "rejected");
  assert.match(bad.status === "rejected" ? bad.feedback : "", /task_type must be one of/);
  const intake = await s.submit(INTAKE, { requestId: "i-submit" });
  assert.deepEqual(intake, { status: "accepted", phase: "intake", next: "specify", state: "active" });

  // Specify: guards deny non-test writes through our tools; the agent writes the spec test with its own tools.
  const hack = await s.callTool("code_create", { path: "src/hack.js", content: "x" }, { requestId: "s-hack" });
  assert.match(hack.content, /^Denied: In the specify phase you may only create or edit test files/);
  assert.equal(existsSync(join(repo, "src/hack.js")), false);
  writeFileSync(join(repo, "test/add.test.js"), ADD_TEST);
  const spec = await s.submit({ test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "add(2,3) returns -1" }, { requestId: "s-submit" });
  assert.equal(spec.status, "accepted");
  assert.equal(s.currentPhase()?.id, "localize");

  // Localize is read-only too.
  assert.match((await s.callTool("shell_run", { command: "echo hi > src/x.js" }, { requestId: "l-shell" })).content, /^Denied: shell_run is not available in the localize phase/);
  assert.equal((await s.submit(LOCALIZATION, { requestId: "l-submit" })).status, "accepted");
  assert.equal(s.currentPhase()?.id, "implement", "protect ran as a code phase and entered implement");
  assert.match(s.currentPhase()!.brief, /Executable spec: `node --test test\/add\.test\.js`/);

  // Guards in implement: a protected-test write and a hook bypass through our tools are denied.
  assert.match((await s.callTool("code_edit", { path: "test/add.test.js", old: "5));", new: "-1));" }, { requestId: "m-tamper-tool" })).content, /protected test file/);
  assert.match((await s.callTool("shell_run", { command: "git commit --no-verify -m x" }, { requestId: "m-bypass" })).content, /^Denied: Commands that bypass hooks/);

  // A failing implementation is rejected by the gate, with feedback, and a new attempt starts.
  const first = await s.submit({ summary: "nothing yet" }, { requestId: "m-submit-1" });
  assert.equal(first.status, "feedback");
  assert.match(first.status === "feedback" ? first.feedback : "", /Verification failed \(spec exit 1/);
  assert.equal(s.currentPhase()?.attempt, 2);

  // Retrying a request id returns the recorded result without re-executing.
  const once = await s.callTool("shell_run", { command: "mkdir -p .harness && echo x >> .harness/counter" }, { requestId: "m-count" });
  const before = journalLength(s);
  const again = await s.callTool("shell_run", { command: "mkdir -p .harness && echo x >> .harness/counter" }, { requestId: "m-count" });
  assert.deepEqual(again, once);
  assert.equal(counterLines(repo), 1, "the command ran once");
  assert.equal(journalLength(s), before, "a retry appends nothing");
  assert.deepEqual(await s.submit({ summary: "nothing yet" }, { requestId: "m-submit-1" }), first, "a retried submit returns the recorded verdict");
  assert.equal(s.currentPhase()?.attempt, 2, "and does not run the gate again");
  await assert.rejects(s.callTool("shell_run", { command: "echo other" }, { requestId: "m-count" }), RequestConflict);

  // An external edit to a protected test (the host agent's own edit tool) is caught by verify()...
  writeFileSync(join(repo, "test/add.test.js"), "process.exit(0)\n");
  const report = await s.verify({ requestId: "m-verify" });
  assert.equal(report.ok, false);
  assert.deepEqual(report.checks[0]?.details?.["changed"], [{ path: "test/add.test.js", status: "modified" }]);

  // Kill the process mid-phase (drop the session) and reopen from the run dir: same state, same recorded responses.
  const snapshot = s.status();
  const length = journalLength(s);
  s = await open(repo); // no input: read from the run dir
  assert.deepEqual(s.status(), snapshot, "state is the fold of the journal");
  assert.equal(journalLength(s), length, "reopening replays; it appends nothing");
  assert.deepEqual(await s.callTool("shell_run", { command: "mkdir -p .harness && echo x >> .harness/counter" }, { requestId: "m-count" }), once);
  assert.equal(counterLines(repo), 1, "still executed once after the reopen");
  assert.deepEqual(await s.verify({ requestId: "m-verify" }), report);

  // ...and by the gate's diff backstop, which also restores the spec version before testing.
  writeFileSync(join(repo, "src/math.js"), readFileSync(join(repo, "src/math.js"), "utf8").replace("return a - b;", "return a + b;"));
  const tampered = await s.submit({ summary: "add() now returns a + b" }, { requestId: "m-submit-2" });
  assert.equal(tampered.status, "feedback");
  assert.match(tampered.status === "feedback" ? tampered.feedback : "", /Protected test files were changed \(test\/add\.test\.js: modified\)/);
  assert.equal(readFileSync(join(repo, "test/add.test.js"), "utf8"), ADD_TEST, "restored to the spec version");
  assert.equal((await s.verify({ requestId: "m-verify-2" })).ok, true);

  // Crash inside the next submit's gate, then reopen: open() completes the interrupted request, and the retry gets its result.
  s = await open(repo, { crashAfterAppends: 7 });
  await assert.rejects(s.submit({ summary: "add() now returns a + b" }, { requestId: "m-submit-3" }), Crash);
  s = await open(repo);
  const done = await s.submit({ summary: "add() now returns a + b" }, { requestId: "m-submit-3" });
  assert.deepEqual(done, { status: "accepted", phase: "implement", next: "review.skeptic", state: "active" });
  const gates = s.status().gates.filter((g) => g.gate === "implementation").map((g) => g.pass);
  assert.deepEqual(gates, [false, false, true], "one verdict per attempt, none repeated by the retry");

  // Review and the code phases after it: finalize, bug-first commits.
  const review = await s.submit({ verdict: "approve", issues: [] }, { requestId: "r-submit" });
  assert.deepEqual(review, { status: "accepted", phase: "review.skeptic", next: null, state: "succeeded" });
  const subjects = execSync("git log --format=%s", { cwd: repo, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(subjects, ["fix: add() subtracts instead of adding", "test: reproduce add() subtracts instead of adding", "init"]);
  assert.equal(execSync("git show HEAD~1:test/add.test.js", { cwd: repo, encoding: "utf8" }), ADD_TEST);

  const out = await s.finish({ requestId: "finish" });
  assert.equal(out.state, "succeeded");
  assert.equal((out.data?.["commits"] as string[]).length, 2);
  const late = await s.callTool("code_view", { path: "src/math.js" }, { requestId: "late" });
  assert.match(late.content, /^No active phase: the run is succeeded/);

  const events = s.events();
  assert.equal(events[0]?.data["driver"], "service");
  assert.equal(events.filter((e) => e.type === "signal.received").length, new Set(events.filter((e) => e.type === "signal.received").map((e) => e.data["request_id"])).size, "each request is journaled once");
  assert.equal(events.filter((e) => e.type === "model.request").length, 0, "no model of ours ran");
  rmSync(repo, { recursive: true, force: true });
});

test("service mode: requests to a session opened for the embedded driver are refused", async () => {
  const repo = fixtureRepo();
  const s = await HarnessSession.open(codingHarness, { repo, input: INPUT, runId: "emb", driver: "embedded", redaction: false });
  await assert.rejects(s.callTool("code_list", {}, { requestId: "x" }), /driven by the embedded driver/);
  rmSync(repo, { recursive: true, force: true });
});
