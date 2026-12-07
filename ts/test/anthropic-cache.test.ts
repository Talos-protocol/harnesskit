import assert from "node:assert/strict";
import { test } from "node:test";
import { systemBlocks } from "../src/adapters/anthropic.ts";

test("cache hint: the stable prefix becomes its own system block with a 1h cache breakpoint", () => {
  const system = "PINNED RULES + SKILL INDEX|phase brief that changes";
  const prefix = "PINNED RULES + SKILL INDEX|".length;
  assert.deepEqual(systemBlocks(system, prefix), [
    { type: "text", text: "PINNED RULES + SKILL INDEX|", cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: "phase brief that changes" },
  ]);
});

test("cache hint: a prefix covering the whole prompt is one cached block; no hint keeps the plain string", () => {
  assert.deepEqual(systemBlocks("all stable", 10), [{ type: "text", text: "all stable", cache_control: { type: "ephemeral", ttl: "1h" } }]);
  assert.equal(systemBlocks("plain", undefined), "plain");
  assert.equal(systemBlocks("plain", 0), "plain");
  assert.equal(systemBlocks("", 5), "", "nothing to cache");
});
