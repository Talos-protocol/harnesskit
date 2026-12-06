import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileJournalStore } from "../src/durable/journal.ts";
import { PhaseScriptAdapter, turn } from "../src/harnesses/common.ts";
import { runCodingAgent } from "../src/harnesses/coding/index.ts";

function fixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hk-coding-"));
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

function script() {
  return new PhaseScriptAdapter({
    intake: [
      turn.call("i1", "code_search", { query: "export function add" }),
      turn.call("i2", "submit_intake", {
        task_type: "bugfix",
        summary: "add() subtracts instead of adding",
        requirements: ["add(a, b) returns a + b"],
        mentioned_files: ["src/math.js"],
        difficulty: "low",
        intent: "add() returns the arithmetic sum of its arguments",
        assumptions: ["Only add() is wrong; sub() is correct"],
      }),
    ],
    specify: [
      turn.call("s1", "code_view", { path: "test/sub.test.js" }),
      turn.call("s2", "code_create", { path: "src/hack.js", content: "x" }), // denied: not a test file
      turn.call("s3", "code_create", { path: "test/add.test.js", content: ADD_TEST }),
      turn.call("s4", "shell_run", { command: "node --test test/add.test.js" }),
      turn.call("s5", "submit_spec", { test_files: ["test/add.test.js"], command: "node --test test/add.test.js", rationale: "Reproduces add(2,3) returning -1." }),
    ],
    localize: [
      turn.call("l1", "code_view", { path: "src/math.js" }),
      turn.call("l2", "submit_localization", {
        hypotheses: [{ summary: "add() uses the - operator", locations: [{ path: "src/math.js", symbol: "add", lines: "1-3" }], confidence: 0.95 }],
        related_tests: ["test/add.test.js"],
      }),
    ],
    implement: [
      turn.call("m1", "code_view", { path: "test/add.test.js" }),
      turn.call("m2", "code_edit", { path: "test/add.test.js", old: "5));", new: "-1));" }), // denied: protected test
      turn.call("m3", "submit_implementation", { summary: "nothing yet" }), // gate fails → feedback
      turn.call("m4", "code_view", { path: "src/math.js" }),
      turn.call("m5", "code_edit", { path: "src/math.js", old: "export function add(a, b) {\n  return a - b;", new: "export function add(a, b) {\n  return a + b;" }),
      turn.call("m6", "shell_run", { command: "npm test" }),
      turn.call("m7", "submit_implementation", { summary: "add() now returns a + b." }),
    ],
    "review.skeptic": [turn.call("r1", "submit_review", { verdict: "approve", issues: [] })],
  });
}

const TASK = "add(2, 3) returns -1 instead of 5. Fix it.";
const models = { main: "scripted:test" };

test("coding agent fixes a bug end to end with gates, guards and bug-first commits", async () => {
  const repo = fixtureRepo();
  const out = await runCodingAgent({ repo, task: TASK, models, adapter: script(), runId: "run1" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.commits.length, 2);

  const log = execSync("git log --format=%s -n 3", { cwd: repo, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(log, ["fix: add() subtracts instead of adding", "test: reproduce add() subtracts instead of adding", "init"]);
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \+ b;/);
  assert.equal(execSync("git status --porcelain", { cwd: repo, encoding: "utf8" }).trim(), "", "clean tree; .harness excluded");

  const events = new FileJournalStore(join(out.runDir, "journal.jsonl")).load();
  const denied = events.filter((e) => e.type === "tool.result" && String(e.data["content"]).startsWith("Denied:"));
  assert.equal(denied.length, 2, "spec-phase source edit and implement-phase test edit both denied");
  const gates = events.filter((e) => e.type === "verify.result").map((e) => [e.data["gate"], e.data["pass"]]);
  assert.deepEqual(gates, [["spec", true], ["implementation", false], ["implementation", true]]);
  assert.equal(out.case.implementation?.attempts, 2);
  rmSync(repo, { recursive: true, force: true });
});

test("coding agent survives crashes mid-run and resumes to the same result", async () => {
  const reference = fixtureRepo();
  const ref = await runCodingAgent({ repo: reference, task: TASK, models, adapter: script(), runId: "ref" });
  const total = new FileJournalStore(join(ref.runDir, "journal.jsonl")).load().length;
  rmSync(reference, { recursive: true, force: true });

  for (const n of [5, Math.floor(total / 3), Math.floor(total / 2), total - 4, total - 1]) {
    const repo = fixtureRepo();
    const crashed = await runCodingAgent({ repo, task: TASK, models, adapter: script(), runId: "r", crashAfterAppends: n });
    assert.equal(crashed.outcome, "crashed", `crash at ${n}`);
    const resumed = await runCodingAgent({ repo, task: TASK, models, adapter: script(), runId: "r" });
    assert.equal(resumed.outcome, "success", `resume after crash at ${n}: ${resumed.reason}`);
    const subjects = execSync("git log --format=%s", { cwd: repo, encoding: "utf8" }).trim().split("\n");
    assert.equal(subjects.length, 3, `exactly two new commits after crash at ${n}: ${subjects.join(" | ")}`);
    rmSync(repo, { recursive: true, force: true });
  }
});
