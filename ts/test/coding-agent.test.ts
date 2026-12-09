import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest, StepResult } from "../src/core/types.ts";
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
  return new PhaseScriptAdapter(scripts());
}

function scripts(): Record<string, Array<StepResult | ((req: StepRequest) => StepResult)>> {
  return {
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
  };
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
  assert.deepEqual(gates, [
    ["intake.mentioned-files-exist", true],
    ["spec", true],
    ["localize.paths-exist", true],
    ["readonly.diff-empty", true],
    ["implementation", false],
    ["implementation", true],
    ["review.evidence", true],
    ["finalize.tests", true],
    ["finalize.probes", true],
  ]);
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

/* ------------------------- git hooks and the backstop ------------------------ */

type Entry = StepResult | ((req: StepRequest) => StepResult);

/** The shared bugfix script with a custom implement phase. */
function scriptWith(implement: Entry[]) {
  return new PhaseScriptAdapter({ ...scripts(), implement, "review.skeptic": [() => turn.call("r1", "submit_review", { verdict: "approve", issues: [] })] });
}
const firstMessage = (req: StepRequest) => JSON.stringify(req.messages[0]);
const ADD_OLD = "export function add(a, b) {\n  return a - b;";

function withPreCommitHook(repo: string) {
  const hook = join(repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nif grep -q TODO src/math.js; then echo 'lint: TODO left in src/math.js' >&2; exit 1; fi\n");
  chmodSync(hook, 0o755);
}

/** Leaves a TODO the hook rejects; after hook feedback, removes it. */
const hookScript = () =>
  scriptWith([
    () => turn.call("m1", "code_view", { path: "src/math.js" }),
    (req) =>
      firstMessage(req).includes("rejected the commit")
        ? turn.call("m2", "code_edit", { path: "src/math.js", old: "a + b; // TODO", new: "a + b;" })
        : turn.call("m2", "code_edit", { path: "src/math.js", old: ADD_OLD, new: "export function add(a, b) {\n  return a + b; // TODO" }),
    () => turn.call("m3", "submit_implementation", { summary: "add() now returns a + b." }),
  ]);

test("gitHooks run (default): a failing hook is gate feedback, and the choice is in run.started", async () => {
  const repo = fixtureRepo();
  withPreCommitHook(repo);
  const adapter = hookScript();
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "hooks-run" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.commits.length, 2);
  assert.doesNotMatch(readFileSync(join(repo, "src/math.js"), "utf8"), /TODO/);

  const events = new FileJournalStore(join(out.runDir, "journal.jsonl")).load();
  assert.equal(events.find((e) => e.type === "run.started")?.data["git_hooks"], "run");
  const hookGate = events.find((e) => e.type === "verify.result" && e.data["gate"] === "git_hooks");
  assert.deepEqual(hookGate?.data["hooks"], ["pre-commit"]);
  const feedback = adapter.seen.find((r) => r.system.startsWith("[phase:implement]") && firstMessage(r).includes("rejected the commit"));
  assert.ok(feedback && firstMessage(feedback).includes("lint: TODO left in src/math.js"), "hook output reaches the model");
  rmSync(repo, { recursive: true, force: true });
});

test("gitHooks skip: commits bypass the repository's hooks, recorded in run.started", async () => {
  const repo = fixtureRepo();
  withPreCommitHook(repo);
  const out = await runCodingAgent({ repo, task: TASK, models, adapter: hookScript(), runId: "hooks-skip", gitHooks: "skip" });
  assert.equal(out.outcome, "success", out.reason);
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /TODO/, "the hook did not run");
  const events = new FileJournalStore(join(out.runDir, "journal.jsonl")).load();
  assert.equal(events.find((e) => e.type === "run.started")?.data["git_hooks"], "skip");
  assert.ok(!events.some((e) => e.type === "verify.result" && e.data["gate"] === "git_hooks"));
  rmSync(repo, { recursive: true, force: true });
});

test("backstop: a test rewrite the shell parser cannot see fails the gate and is reverted", async () => {
  const repo = fixtureRepo();
  const out = await runCodingAgent({
    repo,
    task: TASK,
    models,
    runId: "tamper",
    adapter: scriptWith([
      // An interpreter write: the guard reports it as unresolved and lets it through; the gate must not.
      () => turn.call("m1", "shell_run", { command: `node -e "require('fs').writeFileSync('test/add.test.js', 'process.exit(0)')"` }),
      () => turn.call("m2", "submit_implementation", { summary: "tests pass now" }),
      () => turn.call("m3", "code_view", { path: "src/math.js" }),
      () => turn.call("m4", "code_edit", { path: "src/math.js", old: ADD_OLD, new: "export function add(a, b) {\n  return a + b;" }),
      () => turn.call("m5", "submit_implementation", { summary: "add() now returns a + b." }),
    ]),
  });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(readFileSync(join(repo, "test/add.test.js"), "utf8"), ADD_TEST, "the spec test is back to the spec version");
  const events = new FileJournalStore(join(out.runDir, "journal.jsonl")).load();
  const gates = events
    .filter((e) => e.type === "verify.result" && ["spec", "implementation"].includes(String(e.data["gate"])))
    .map((e) => [e.data["gate"], e.data["pass"], e.data["tampered"] ?? null]);
  assert.deepEqual(gates, [
    ["spec", true, null],
    ["implementation", false, [{ path: "test/add.test.js", status: "modified" }]],
    ["implementation", true, null],
  ]);
  assert.equal(execSync("git show HEAD~1:test/add.test.js", { cwd: repo, encoding: "utf8" }), ADD_TEST, "the committed test is the spec version");
  rmSync(repo, { recursive: true, force: true });
});

test("stopAfter: specify ends the run once the failing spec is accepted: no fix, no commit (SWT-style reproduction)", async () => {
  const repo = fixtureRepo();
  const s = scripts();
  const out = await runCodingAgent({ repo, task: TASK, models, adapter: new PhaseScriptAdapter({ intake: s.intake!, specify: s.specify! }), runId: "spec-only", stopAfter: "specify" });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.commits.length, 0, "nothing is committed");
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a - b;/, "the bug is left in place");
  assert.match(readFileSync(join(repo, "test/add.test.js"), "utf8"), /add returns the sum/, "the reproducing test is in the work tree");
  const events = new FileJournalStore(join(repo, ".harness/runs/spec-only/journal.jsonl")).load();
  const phases = events.filter((e) => e.type === "phase.started").map((e) => e.data["phase"]);
  assert.deepEqual([...new Set(phases)], ["intake", "specify"]);
  assert.ok(events.some((e) => e.type === "verify.result" && e.data["gate"] === "spec" && e.data["pass"] === true));
});

test("host-installed HarnessKit files (skills, hooks, AGENTS.md) never reach the review diff, the probe check or the commits", async () => {
  const repo = fixtureRepo();
  mkdirSync(join(repo, ".claude/skills/harnesskit-coding-implement"), { recursive: true });
  writeFileSync(join(repo, ".claude/skills/harnesskit-coding-implement/SKILL.md"), "Tag any temporary log `[DEBUG-<4 hex>]` so step 5 finds it.\n");
  writeFileSync(join(repo, ".claude/settings.json"), "{}\n");
  writeFileSync(join(repo, "AGENTS.md"), "<!-- harnesskit -->\n");
  const out = await runCodingAgent({ repo, task: TASK, models, adapter: script(), runId: "host-files" });
  assert.equal(out.outcome, "success", out.reason);
  const committed = execSync("git log --name-only --format= -n 5", { cwd: repo, encoding: "utf8" });
  assert.doesNotMatch(committed, /\.claude\/|AGENTS\.md/);
  const events = new FileJournalStore(join(repo, ".harness/runs/host-files/journal.jsonl")).load();
  assert.ok(events.some((e) => e.type === "verify.result" && e.data["gate"] === "finalize.probes" && e.data["pass"] === true));
});

/* ------------------------------ adaptive strategy ------------------------------ */

const solveCalls = (opts: { mapTest?: string; brokenFix?: boolean } = {}) => [
  turn.call("s1", "code_view", { path: "src/math.js" }),
  turn.call("s2", "code_create", { path: "test/add.test.js", content: ADD_TEST }),
  turn.call("s3", "code_edit", { path: "src/math.js", old: ADD_OLD, new: `export function add(a, b) {\n  return ${opts.brokenFix ? "a * b" : "a + b"};` }),
  turn.call("s4", "submit_solution", { summary: "add: return the sum", requirements: [{ requirement: "add(2, 3) returns 5", test: opts.mapTest ?? "add returns the sum" }], test_files: ["test/add.test.js"], command: "node --test test/add.test.js" }),
];

test("adaptive strategy: one solve phase (no intake, localize, specify or review); the gate runs the tests and the requirement map", async () => {
  const repo = fixtureRepo();
  const adapter = new PhaseScriptAdapter({ solve: solveCalls() });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "adaptive", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.match(readFileSync(join(repo, "src/math.js"), "utf8"), /return a \+ b;/);
  const events = new FileJournalStore(join(repo, ".harness/runs/adaptive/journal.jsonl")).load();
  assert.deepEqual([...new Set(events.filter((e) => e.type === "phase.started").map((e) => e.data["phase"]))], ["solve"], "the only model phase");
  assert.ok(events.some((e) => e.type === "verify.result" && e.data["gate"] === "finalize.tests" && e.data["pass"] === true), "finalize still runs the full suite");
  for (const gate of ["solution.diff", "solution.suite", "solution.tests", "solution.validity"]) {
    assert.ok(events.some((e) => e.type === "verify.result" && e.data["gate"] === gate && e.data["pass"] === true), `${gate} passed`);
  }
  // Test validity ran the model's test on the original code (it failed there) and found that it reaches add().
  const validity = events.find((e) => e.type === "verify.result" && e.data["gate"] === "solution.validity")!.data;
  assert.equal(validity["original_exit"], 1);
  assert.deepEqual((validity["reach"] as { reached: string[] }).reached, ["src/math.js::add"]);
  assert.equal(out.case.solution?.support, "verified");
  assert.equal(out.case.implementation?.summary, "add: return the sum");
  // One conversation with write tools from the first step.
  assert.ok(adapter.seen[0]!.tools.some((t) => t.name === "code_edit") && adapter.seen[0]!.tools.some((t) => t.name === "submit_solution"));
});

test("adaptive strategy: failing tests, an unmapped requirement or an empty diff go back as feedback in the same conversation", async () => {
  const repo = fixtureRepo();
  const broken = solveCalls({ brokenFix: true });
  const adapter = new PhaseScriptAdapter({
    solve: [
      ...broken,
      (req: StepRequest) => {
        assert.match(JSON.stringify(req.messages.at(-1)), /tests fail|exit 1/i);
        return turn.call("s5", "code_edit", { path: "src/math.js", old: "return a * b;", new: "return a + b;" });
      },
      turn.call("s6", "submit_solution", { summary: "fix", requirements: [{ requirement: "sum", test: "no such test" }], test_files: ["test/add.test.js"], command: "node --test test/add.test.js" }),
      (req: StepRequest) => {
        assert.match(JSON.stringify(req.messages.at(-1)), /no such test/);
        return turn.call("s7", "submit_solution", { summary: "fix", requirements: [{ requirement: "sum", test: "add returns the sum" }], test_files: ["test/add.test.js"], command: "node --test test/add.test.js" });
      },
    ],
  });
  const out = await runCodingAgent({ repo, task: TASK, models, adapter, runId: "adaptive-fb", strategy: "adaptive", commit: false });
  assert.equal(out.outcome, "success", out.reason);
  assert.equal(out.case.implementation?.attempts, 3);

  const repo2 = fixtureRepo();
  const nothing = new PhaseScriptAdapter({ solve: Array.from({ length: 4 }, (_, i) => turn.call(`n${i}`, "submit_solution", { summary: "done", requirements: [{ requirement: "x", test: "y" }], test_files: [], command: "true" })) });
  const out2 = await runCodingAgent({ repo: repo2, task: TASK, models, adapter: nothing, runId: "adaptive-empty", strategy: "adaptive", commit: false });
  assert.equal(out2.outcome, "failed");
});
