import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnv } from "../src/env.js";
import { requireKeys } from "../src/require.js";

test("parseEnv", () => {
  assert.deepEqual(parseEnv("A=1\n\n# comment\n  B = two  \nURL=postgres://u:p@h/db?x=1\n"), { A: "1", B: "two", URL: "postgres://u:p@h/db?x=1" });
});

test("requireKeys", () => {
  const cfg = { A: "1", B: "" };
  assert.equal(requireKeys(cfg, ["A"]), cfg);
  assert.throws(() => requireKeys(cfg, ["A", "B", "C"]), (e) => e instanceof Error && /B/.test(e.message) && /C/.test(e.message));
});
