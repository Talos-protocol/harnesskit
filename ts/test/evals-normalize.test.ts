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

test("normalizedTrajectory: sha256 digests (input hashes over commit ids) are volatile too", () => {
  const h = (x: string) => normalizedTrajectory(journal({ name: "gate.tree_unchanged", input_hash: x }));
  assert.equal(h("551843666e4255fe1529b46be64a0d3fcb147485186582da28a8a7d090fce339"), h("86101de2b1bdb36a1e9832e77b5f06d1e5a600ed5c600b1686ee8001d1be6cec"));
});
