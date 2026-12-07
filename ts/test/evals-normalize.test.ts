import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizedTrajectory } from "../src/evals/components/durable-scenarios.ts";

const journal = (data: Record<string, unknown>) => {
  const p = join(mkdtempSync(join(tmpdir(), "hk-norm-")), "journal.jsonl");
  writeFileSync(p, JSON.stringify({ v: "harnesskit/0.1", run_id: "r", seq: 0, ts: "t", type: "activity.completed", data }) + "\n");
  return p;
};

test("normalizedTrajectory: numeric timings and commit shas are volatile; everything else counts", () => {
  const a = normalizedTrajectory(journal({ result: { startedAtMs: 1765123456789, durationMs: 1234, sha: "9fceb02a1", files: 3 } }));
  const b = normalizedTrajectory(journal({ result: { startedAtMs: 1765999999999, durationMs: 98, sha: "1ae451c77", files: 3 } }));
  assert.equal(a, b, "timings and shas differ between identical runs");
  const c = normalizedTrajectory(journal({ result: { startedAtMs: 1, durationMs: 1, sha: "abcdef1", files: 4 } }));
  assert.notEqual(a, c, "a real difference still shows");
});
