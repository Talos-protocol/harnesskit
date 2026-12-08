import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StepRequest } from "../src/core/types.ts";
import { defineHarness, DONE, HarnessSession, runEmbedded, turn } from "../src/kernel/index.ts";
import { modelFamily, modelNotes } from "../src/kernel/integration.ts";

/* Per-model prompt packs: wording tuned for one model family is appended only for that family, and only when the harness opts in. */

test("modelFamily: provider and gateway refs map to a family; unknown models get the conservative open pack", () => {
  assert.equal(modelFamily("anthropic:claude-opus-5-5"), "claude");
  assert.equal(modelFamily("openai-compatible:kaggle/anthropic/claude-sonnet-5@default"), "claude");
  assert.equal(modelFamily("openai-compatible:kaggle/google/gemini-3-flash-preview"), "gemini");
  assert.equal(modelFamily("gemini:gemini-3.8-flash"), "gemini");
  assert.equal(modelFamily("openai:gpt-5.6-sol"), "gpt");
  assert.equal(modelFamily("openai-compatible:openrouter/openai/gpt-oss-120b"), "open");
  assert.equal(modelFamily("openai-compatible:ollama/qwen3:32b"), "open");
  assert.equal(modelFamily("scripted:test"), null);
  assert.match(modelNotes("gemini")!, /submit tool/);
  assert.equal(modelNotes(null), undefined);
});

function h(on: boolean) {
  return defineHarness<object, Record<string, unknown>, object>({
    name: "notes", version: "1", case: () => ({}), state: () => ({}), start: "only", ...(on ? { modelNotes: true } : {}),
    phases: { only: { instructions: "Do it.", brief: () => "go", submit: { name: "submit_it", description: "Submit.", schema: { properties: {} } }, budgets: { maxSteps: 2 }, next: () => DONE } },
  });
}

test("embedded driver: the family's notes follow the phase instructions when the harness opts in; otherwise the prompt is unchanged", async () => {
  for (const [on, model, expect] of [[true, "openai-compatible:kaggle/google/gemini-3-flash-preview", /^\[phase:only\]\nDo it\.\n\n## Notes for this model\n- Act through tool calls/], [false, "openai-compatible:kaggle/google/gemini-3-flash-preview", /^\[phase:only\]\nDo it\.$/], [true, "scripted:test", /^\[phase:only\]\nDo it\.$/]] as const) {
    const repo = mkdtempSync(join(tmpdir(), "hk-notes-"));
    const seen: StepRequest[] = [];
    const adapter = { provider: "scripted", async step(req: StepRequest) { seen.push(req); return turn.call("c", "submit_it", {}); } };
    const s = await HarnessSession.open(h(on), { repo, input: {}, driver: "embedded", redaction: false });
    await runEmbedded(s, { roles: { main: { model, adapter } } });
    assert.match(seen[0]!.system, expect);
    rmSync(repo, { recursive: true, force: true });
  }
});
