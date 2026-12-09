import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelAdapter, StepRequest } from "../src/core/types.ts";
import { call } from "../src/evals/adapters.ts";
import { runMultiAgent } from "../src/recipes/multi/index.ts";

/*
 * Multi, adaptive strategy: the supervisor sees a repository map (not just the
 * goal) and may plan a single task for a small goal; each task agent runs the
 * coding recipe's adaptive strategy (one solve conversation) instead of the
 * five-phase pipeline.
 */

const WS = join(import.meta.dirname, "../../evals/suites/orchestration-projects/tasks/multiply-square/workspace");

test("adaptive multi: the supervisor gets the repository map; task agents run the adaptive coding strategy and their work is merged", async () => {
  const repo = join(mkdtempSync(join(tmpdir(), "hk-ma-")), "repo");
  cpSync(WS, repo, { recursive: true });
  execSync("git init -q -b main && git config user.email e@e && git config user.name e && git add -A && git commit -qm task", { cwd: repo });
  const phases: string[] = [];
  let decomposeBrief = "";
  const firstUser = (req: StepRequest) => req.messages[0]!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  const TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/ops.js";\ntest("multiply 3 4", () => assert.equal(multiply(3, 4), 12));\n';
  const child = [
    call("code_create", { path: "test/ops.test.js", content: TEST }),
    call("code_create", { path: "src/ops.js", content: "export function multiply(a, b) {\n  return a * b;\n}\n" }),
    call("submit_solution", { summary: "add multiply", requirements: [{ requirement: "multiply(a, b)", test: "multiply 3 4" }], test_files: ["test/ops.test.js"], command: "node --test test/ops.test.js" }),
  ];
  const adapter: ModelAdapter = {
    provider: "scripted",
    async step(req) {
      const phase = /^\[phase:([\w.-]+)\]/.exec(req.system)![1]!;
      phases.push(phase);
      if (phase === "decompose") {
        decomposeBrief = firstUser(req);
        return call("submit_dag", { tasks: [{ id: "t1", title: "multiply", objective: "Add multiply(a, b) in src/ops.js with a test.", depends_on: [], acceptance_command: "node --test test/ops.test.js", area: ["src/ops.js", "test/ops.test.js"], do_not_modify: [], mechanical: false }], global_acceptance: "node --test", assumptions: [] });
      }
      return structuredClone(child[req.messages.filter((m) => m.role === "assistant").length]!);
    },
  };
  const out = await runMultiAgent({ repo, goal: "Add multiply(a, b) exported from src/ops.js, with tests.", models: { main: "scripted:oracle", reviewer: "scripted:oracle", worker: "scripted:oracle" }, adapter, runId: "ma", strategy: "adaptive" });
  assert.equal(out.outcome, "success", out.reason);
  assert.match(decomposeBrief, /Repository map:[\s\S]*test\//, "the supervisor plans with a map of the repository");
  assert.deepEqual([...new Set(phases)], ["decompose", "solve"], "task agents use the adaptive coding strategy");
  assert.match(execSync(`git show ${out.integrationBranch}:src/ops.js`, { cwd: repo, encoding: "utf8" }), /multiply/);
});

test("adaptive multi: a worker's own new test file and generated caches are not scope violations (release-1 ClassEval failure)", async () => {
  const repo = join(mkdtempSync(join(tmpdir(), "hk-ma-")), "repo");
  cpSync(WS, repo, { recursive: true });
  execSync("git init -q -b main && git config user.email e@e && git config user.name e && git add -A && git commit -qm task", { cwd: repo });
  const TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { multiply } from "../src/ops.js";\ntest("multiply 3 4", () => assert.equal(multiply(3, 4), 12));\n';
  const child = [
    call("code_create", { path: "test/ops_worker.test.js", content: TEST }),
    call("code_create", { path: "src/ops.js", content: "export function multiply(a, b) {\n  return a * b;\n}\n" }),
    // What running Python tests leaves behind.
    call("shell_run", { command: "mkdir -p src/__pycache__ .pytest_cache && echo x > src/__pycache__/ops.cpython-312.pyc && echo y > .pytest_cache/README" }),
    call("submit_solution", { summary: "add multiply", requirements: [{ requirement: "multiply(a, b)", test: "multiply 3 4" }], test_files: ["test/ops_worker.test.js"], command: "node --test test/ops_worker.test.js" }),
  ];
  const adapter: ModelAdapter = {
    provider: "scripted",
    async step(req) {
      const phase = /^\[phase:([\w.-]+)\]/.exec(req.system)![1]!;
      // The plan owns only the source file, as ClassEval plans did.
      if (phase === "decompose") return call("submit_dag", { tasks: [{ id: "t1", title: "multiply", objective: "Add multiply(a, b) in src/ops.js.", depends_on: [], acceptance_command: "node --test test/ops_worker.test.js", area: ["src/ops.js"], do_not_modify: [], mechanical: false }], global_acceptance: "node --test", assumptions: [] });
      return structuredClone(child[req.messages.filter((m) => m.role === "assistant").length]!);
    },
  };
  const out = await runMultiAgent({ repo, goal: "Add multiply(a, b) exported from src/ops.js.", models: { main: "scripted:oracle", reviewer: "scripted:oracle", worker: "scripted:oracle" }, adapter, runId: "ma2", strategy: "adaptive" });
  assert.equal(out.outcome, "success", out.reason);
  const merged = execSync(`git ls-tree -r --name-only ${out.integrationBranch}`, { cwd: repo, encoding: "utf8" });
  assert.match(merged, /src\/ops\.js/);
  assert.match(merged, /test\/ops_worker\.test\.js/, "the worker's new test is merged");
  assert.doesNotMatch(merged, /__pycache__|\.pytest_cache/, "generated caches are never committed");
});
