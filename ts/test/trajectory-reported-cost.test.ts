import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SPEC_VERSION } from "../src/core/types.ts";
import { FileJournalStore } from "../src/durable/journal.ts";
import { metricsOf } from "../src/evals/trajectory.ts";

/* A gateway that bills per call (the Kaggle model proxy) reports cost on each response; metrics use it when every response of a model has it. */

function journal(steps: { model: string; usage: Record<string, number> }[]): string {
  const p = join(mkdtempSync(join(tmpdir(), "hk-cost-")), "journal.jsonl");
  const j = new FileJournalStore(p);
  steps.forEach((s, i) => j.append({ v: SPEC_VERSION, run_id: "r", seq: i + 1, ts: "2026-12-08T00:00:00Z", type: "model.response", data: { model: s.model, usage: s.usage } }));
  return p;
}

test("metrics: reported per-call cost is summed for a model the pricing table does not know", () => {
  const m = "openai-compatible:kaggle/google/gemini-3-flash-preview";
  const p = journal([{ model: m, usage: { input_tokens: 100, output_tokens: 10, cost_usd: 0.0012 } }, { model: m, usage: { input_tokens: 50, output_tokens: 5, cost_usd: 0.0008 } }]);
  const r = metricsOf([p], { real_usage: true });
  assert.equal(r.cost_usd, 0.002);
  assert.ok(r.cost_notes.some((n) => /reported/.test(n)), r.cost_notes.join("; "));
});

test("metrics: a model with any response lacking a reported cost falls back to the pricing table (unknown model: null)", () => {
  const m = "openai-compatible:kaggle/google/gemini-3-flash-preview";
  const p = journal([{ model: m, usage: { input_tokens: 100, output_tokens: 10, cost_usd: 0.0012 } }, { model: m, usage: { input_tokens: 50, output_tokens: 5 } }]);
  assert.equal(metricsOf([p], { real_usage: true }).cost_usd, null);
});
