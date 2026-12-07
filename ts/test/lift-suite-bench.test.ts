import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BENCHMARKS } from "../src/evals/external/index.ts";
import { SuiteBenchmark } from "../src/evals/external/suite-bench.ts";

const bench = new SuiteBenchmark("coding-tasks");

test("suite benchmark: registered as hk-coding-tasks; every task carries its split and the task text as the prompt", async () => {
  assert.ok(BENCHMARKS["hk-coding-tasks"]);
  const tasks = await bench.tasks();
  assert.equal(tasks.length, 8);
  const t = tasks.find((x) => x.id === "fix-add-sign")!;
  assert.match(t.prompt, /add\(2, 3\) returns -1 instead of 5/);
  assert.equal(t.meta["split"], "dev");
  assert.deepEqual(bench.harnessFor(t), { name: "coding", input: {} });
  assert.match(bench.version, /^coding-tasks@0\.1\.0$/);
});

test("suite benchmark: a fresh workspace is a git repo with the task's files; unchanged code fails the hidden tests", async () => {
  const t = (await bench.tasks()).find((x) => x.id === "fix-add-sign")!;
  const ws = await bench.prepare(t, mkdtempSync(join(tmpdir(), "hk-sb-")));
  assert.match(readFileSync(join(ws, "src/math.js"), "utf8"), /return a - b/);
  assert.equal(execSync("git log --format=%s", { cwd: ws, encoding: "utf8" }).trim(), "task");
  const pred = await bench.collect(t, ws, "");
  const [g] = await bench.grade([pred!], { runId: "t", outDir: mkdtempSync(join(tmpdir(), "hk-sb-out-")) });
  assert.equal(g!.task, "fix-add-sign");
  assert.equal(g!.pass, false);
  assert.equal(g!.status, "unresolved");
});

test("suite benchmark: the oracle (known-good edits) passes the hidden tests for every task", async () => {
  const tasks = await bench.tasks();
  const preds = await bench.oracle(tasks);
  assert.equal(preds.length, 8);
  const grades = await bench.grade(preds, { runId: "oracle", outDir: mkdtempSync(join(tmpdir(), "hk-sb-out-")) });
  assert.deepEqual(grades.filter((g) => !g.pass).map((g) => `${g.task}: ${JSON.stringify(g.details).slice(0, 200)}`), []);
});

test("suite benchmark: the prediction carries the final files, so it still grades after the runner deletes the checkout", async () => {
  const t = (await bench.tasks()).find((x) => x.id === "fix-add-sign")!;
  const ws = await bench.prepare(t, mkdtempSync(join(tmpdir(), "hk-sb-")));
  writeFileSync(join(ws, "src/math.js"), readFileSync(join(ws, "src/math.js"), "utf8").replace("return a - b", "return a + b"));
  // Host-installed harness files and dependencies are not part of the answer.
  mkdirSync(join(ws, ".claude"), { recursive: true });
  writeFileSync(join(ws, ".claude/settings.json"), "{}");
  mkdirSync(join(ws, "node_modules/x"), { recursive: true });
  writeFileSync(join(ws, "node_modules/x/index.js"), "");
  const pred = await bench.collect(t, ws, "");
  const files = (pred!.payload as { files: Record<string, string> }).files;
  assert.ok(files["src/math.js"]?.includes("return a + b"));
  assert.equal(Object.keys(files).some((f) => f.startsWith(".claude/") || f.startsWith("node_modules/") || f.startsWith(".git/")), false);
  rmSync(ws, { recursive: true, force: true });
  const roundTripped = JSON.parse(JSON.stringify(pred));
  const [g] = await bench.grade([roundTripped], { runId: "t", outDir: mkdtempSync(join(tmpdir(), "hk-sb-out-")) });
  assert.equal(g!.pass, true, JSON.stringify(g!.details).slice(0, 400));
});
