import assert from "node:assert/strict";
import { test } from "node:test";
import { stableEnv, type EnvRecord } from "../src/env/probe.ts";

test("stableEnv drops probe timestamps so capsules written on resume are byte-identical", () => {
  const rec = { env_hash: "h", fingerprint: { os: "linux" }, capabilities: { exec: true }, probed_at: "2026-12-07T00:00:00Z", duration_ms: 12 } as unknown as EnvRecord;
  assert.deepEqual(Object.keys(stableEnv(rec)).sort(), ["capabilities", "env_hash", "fingerprint"]);
});
