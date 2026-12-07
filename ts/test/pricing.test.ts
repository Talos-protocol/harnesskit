import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilityTables, costOf } from "../src/evals/pricing.ts";

const U = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 0, cache_write_tokens: 0 };

test("pricing: every capabilities file is read, by provider and alias", () => {
  const t = capabilityTables();
  for (const p of ["anthropic", "openai", "gemini", "google"]) assert.ok(t.has(p), p);
  assert.equal(t.get("google"), t.get("gemini"));
  for (const file of new Set(t.values())) {
    assert.match(file.as_of, /^\d{4}-\d{2}-\d{2}$/);
    for (const [id, m] of Object.entries(file.models)) if (m.pricing) assert.ok("input_per_mtok" in m.pricing && "output_per_mtok" in m.pricing, `${file.provider}/${id}`);
  }
});

test("pricing: openai and gemini costs; unknown prices stay null", () => {
  assert.equal(costOf("openai:gpt-6.2-sol", U).usd, 3);
  assert.equal(costOf("openai:gpt-6.2-sol", { ...U, cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000 }).usd, 3 + 0.1 + 2.5, "default-TTL (30m) write rate");
  assert.equal(costOf("openai:gpt-5.4", { ...U, cache_write_tokens: 10 }).usd, null, "no write price stated for pre-5.6 models");
  assert.equal(costOf("gemini:gemini-4-hydrogen", { ...U, cache_read_tokens: 1_000_000 }).usd, 1.5 + 0.75 + 0.075);
  assert.equal(costOf("google:gemini-4-hydrogen", U).usd, costOf("gemini:gemini-4-hydrogen", U).usd);
  assert.equal(costOf("openai-compatible:ollama/llama3.1:8b", U).usd, null);
  assert.equal(costOf("anthropic:claude-fable-5-2", { ...U, cache_write_tokens: 1_000_000 }).usd, 8 + 4 + 10, "anthropic 5m write rate still used");
});
