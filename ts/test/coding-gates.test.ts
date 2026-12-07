import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileJournalStore } from "../src/durable/journal.ts";
import { HarnessSession, PhaseScriptAdapter, turn } from "../src/kernel/index.ts";
import { codingHarness, runCodingAgent } from "../src/recipes/coding/index.ts";

/*
 * The coding gates its skills promise (skills/coding/*, shared/verification-before-done):
 * intake.mentioned-files-exist, localize.paths-exist, readonly.diff-empty,
 * review.evidence, finalize.tests and finalize.probes.
 */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-coding-gates-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fx", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return a - b;\n}\n");
  writeFileSync(join(dir, "src/other.js"), "export const other = 1;\n");
  execSync("git init -q -b main && git -c user.email=t@t -c user.name=t add -A && git -c user.email=t@t -c user.name=t commit -q -m init && git config user.email t@t && git config user.name t", { cwd: dir });
  return dir;
}

const intake = (mentioned: string[], type = "feature") => ({ task_type: type, summary: "add() subtracts", requirements: ["add(a, b) returns a + b"], mentioned_files: mentioned, difficulty: "low", intent: "add sums", assumptions: [] });
const loc = (path: string) => ({ hypotheses: [{ summary: "add uses -", locations: [{ path, symbol: "add", lines: "1-3" }], confidence: 0.9 }], related_tests: [] });
const gatesOf = (s: HarnessSession) => s.status().gates.map((g) => [g.phase, g.gate, g.pass]);

test("intake.mentioned-files-exist: for a bug, a mentioned file that is not in the work tree is feedback; a real one passes", async () => {
  const dir = repo();
  const s = await HarnessSession.open(codingHarness, { repo: dir, input: { task: "Make add() add." }, redaction: false, memoryMode: "off" });
  const bad = await s.submit(intake(["src/math.js:2", "src/planned.js"], "bugfix"), { requestId: "i1" });
  assert.equal(bad.status, "feedback", JSON.stringify(bad));
  assert.match(bad.status === "feedback" ? bad.feedback : "", /src\/planned\.js[\s\S]*requirements/);
  const ok = await s.submit(intake(["src/math.js:2"], "bugfix"), { requestId: "i2" });
  assert.equal(ok.status, "accepted");
  assert.deepEqual(gatesOf(s), [
    ["intake", "intake.mentioned-files-exist", false],
    ["intake", "intake.mentioned-files-exist", true],
  ]);
  rmSync(dir, { recursive: true, force: true });
});

test("intake.mentioned-files-exist: other work may name files it creates (recorded as planned); a path outside the work tree is feedback", async () => {
  const dir = repo();
  const s = await HarnessSession.open(codingHarness, { repo: dir, input: { task: "Extract tax into lib/tax.js." }, redaction: false, memoryMode: "off" });
  const bad = await s.submit(intake(["src/math.js", "lib/tax.js", "../tax.js"], "refactor"), { requestId: "i1" });
  assert.equal(bad.status, "feedback");
  assert.match(bad.status === "feedback" ? bad.feedback : "", /: \.\.\/tax\.js\./);
  assert.equal((await s.submit(intake(["src/math.js", "lib/tax.js"], "refactor"), { requestId: "i2" })).status, "accepted");
  const verdict = s.events().filter((e) => e.type === "verify.result").at(-1)!.data;
  assert.equal(verdict["pass"], true);
  assert.deepEqual(verdict["planned"], ["lib/tax.js"]);
  rmSync(dir, { recursive: true, force: true });
});

test("localize: cited paths must exist (localize.paths-exist) and the tree must be as localize found it (readonly.diff-empty)", async () => {
  const dir = repo();
  const s = await HarnessSession.open(codingHarness, { repo: dir, input: { task: "Make add() add." }, redaction: false, memoryMode: "off" });
  assert.equal((await s.submit(intake(["src/math.js"], "bugfix"), { requestId: "i" })).status, "accepted");
  writeFileSync(join(dir, "test/add.test.js"), ADD_TEST);
  const spec = await s.submit({ test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "add(2,3) is -1" }, { requestId: "s" });
  assert.equal(spec.status, "accepted", JSON.stringify(spec));
  assert.equal(s.status().phase, "localize");

  // A bug lives in code that exists: a missing path is feedback.
  const missing = await s.submit(loc("src/maths.js"), { requestId: "l1" });
  assert.equal(missing.status, "feedback");
  assert.match(missing.status === "feedback" ? missing.feedback : "", /src\/maths\.js/);

  // A host agent edits during the read-only phase with its own tools. (A different size: the snapshot's
  // private index is a fresh copy, so a same-size edit in the same second as the last commit can look clean.)
  writeFileSync(join(dir, "src/math.js"), "export function add(a, b) {\n  return (a + b);\n}\n");
  writeFileSync(join(dir, "src/scratch.js"), "x\n");
  const edited = await s.submit(loc("src/math.js"), { requestId: "l2" });
  assert.equal(edited.status, "feedback");
  assert.match(edited.status === "feedback" ? edited.feedback : "", /read-only[\s\S]*src\/math\.js: modified, src\/scratch\.js: added/);

  execSync("git checkout -- src/math.js && rm src/scratch.js", { cwd: dir });
  const ok = await s.submit(loc("src/math.js"), { requestId: "l3" });
  assert.equal(ok.status, "accepted", JSON.stringify(ok));
  assert.deepEqual(
    gatesOf(s).filter(([p]) => p === "localize"),
    [
      ["localize", "localize.paths-exist", false],
      ["localize", "localize.paths-exist", true],
      ["localize", "readonly.diff-empty", false],
      ["localize", "localize.paths-exist", true],
      ["localize", "readonly.diff-empty", true],
    ],
  );
  rmSync(dir, { recursive: true, force: true });
});

const ADD_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add", () => assert.equal(add(2, 3), 5));\n';

/** A bugfix run whose implement step is `edit` and whose reviewer submits `review`. */
function bugfix(edit: string, review: object) {
  return new PhaseScriptAdapter({
    intake: [turn.call("i", "submit_intake", intake(["src/math.js"], "bugfix"))],
    specify: [turn.call("s1", "code_create", { path: "test/add.test.js", content: ADD_TEST }), turn.call("s2", "submit_spec", { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "add(2,3) is -1" })],
    localize: [turn.call("l", "submit_localization", loc("src/math.js"))],
    implement: [turn.call("m1", "code_view", { path: "src/math.js" }), turn.call("m2", "code_edit", { path: "src/math.js", old: "return a - b;", new: edit }), turn.call("m3", "submit_implementation", { summary: "add() returns a + b" })],
    "review.skeptic": [turn.call("r", "submit_review", review)],
  });
}

const journalGates = (runDir: string) =>
  new FileJournalStore(join(runDir, "journal.jsonl"))
    .load()
    .filter((e) => e.type === "verify.result")
    .map((e) => e.data);

test("review.evidence: blocking issues without evidence or outside the diff are discarded and recorded; finalize records its verdicts", async () => {
  const dir = repo();
  const review = {
    verdict: "request_changes",
    issues: [
      { severity: "blocking", location: "src/other.js:1", evidence: "other is 1", options: ["leave it"] },
      { severity: "blocking", location: "src/math.js:2", evidence: "  ", options: ["x"] },
      { severity: "non_blocking", location: "src/math.js:2", evidence: "", options: [] },
    ],
  };
  const out = await runCodingAgent({ repo: dir, task: "add(2, 3) returns -1. Fix it.", models: { main: "scripted:test" }, adapter: bugfix("return a + b;", review), runId: "ev", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  const verdicts = journalGates(out.runDir);
  const ev = verdicts.find((v) => v["gate"] === "review.evidence")!;
  assert.equal(ev["pass"], false);
  assert.equal(ev["phase"], "review.skeptic");
  assert.deepEqual(ev["counted"], 0);
  assert.deepEqual(ev["discarded"], ["src/other.js:1: not in the diff", "src/math.js:2: no evidence"]);
  const fin = verdicts.filter((v) => String(v["gate"]).startsWith("finalize."));
  assert.deepEqual(
    fin.map((v) => [v["gate"], v["pass"]]),
    [
      ["finalize.tests", true],
      ["finalize.probes", true],
    ],
  );
  assert.equal(fin[0]!["exit_code"], 0);
  rmSync(dir, { recursive: true, force: true });
});

test("review.evidence: an evidenced blocking issue in the diff counts and sends the change back to implement", async () => {
  const dir = repo();
  const review = { verdict: "request_changes", issues: [{ severity: "blocking", location: "src/math.js:2", evidence: "add(2, 3) still returns -1", options: ["use +"] }] };
  const out = await runCodingAgent({ repo: dir, task: "add(2, 3) returns -1. Fix it.", models: { main: "scripted:test" }, adapter: bugfix("return a + b;", review), runId: "ev2", commit: false, reviewRounds: 1 });
  assert.equal(out.outcome, "failed");
  assert.match(out.reason ?? "", /1 blocking issue\(s\) unresolved/);
  const ev = journalGates(out.runDir).find((v) => v["gate"] === "review.evidence")!;
  assert.equal(ev["pass"], true);
  assert.equal(ev["counted"], 1);
  rmSync(dir, { recursive: true, force: true });
});

test("finalize.probes: a [DEBUG-] probe left in the diff is a recorded failing verdict, and the run fails", async () => {
  const dir = repo();
  const approve = { verdict: "approve", issues: [] };
  const out = await runCodingAgent({ repo: dir, task: "add(2, 3) returns -1. Fix it.", models: { main: "scripted:test" }, adapter: bugfix("console.error('[DEBUG-1] add', a, b); return a + b;", approve), runId: "probe", commit: false });
  assert.equal(out.outcome, "failed");
  assert.match(out.reason ?? "", /debug probes/);
  const fin = journalGates(out.runDir).filter((v) => String(v["gate"]).startsWith("finalize."));
  assert.deepEqual(
    fin.map((v) => [v["gate"], v["pass"]]),
    [
      ["finalize.tests", true],
      ["finalize.probes", false],
    ],
  );
  assert.match(String(fin[1]!["probes"]), /\[DEBUG-1\]/);
  rmSync(dir, { recursive: true, force: true });
});
