import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize, sha256Hex } from "../src/core/jcs.ts";
import { CONFORMANCE_DIR } from "../src/conformance/runner.ts";
import { truncateCodePoints } from "../src/runtime/tool.ts";

type Vector = { name: string; input: string; canonical: string; sha256: string };
const vectors = JSON.parse(readFileSync(join(CONFORMANCE_DIR, "../spec/examples/jcs-vectors.json"), "utf8")) as Vector[];

for (const v of vectors) {
  test(`jcs: ${v.name}`, () => {
    const c = canonicalize(JSON.parse(v.input));
    assert.equal(c, v.canonical);
    assert.equal(sha256Hex(c), v.sha256);
  });
}

test("jcs rejects non-finite numbers", () => {
  assert.throws(() => canonicalize({ x: Number.NaN }));
});

test("truncation counts code points, not UTF-16 units", () => {
  assert.equal(truncateCodePoints("😀😀😀", 2), "😀😀\n[truncated: 1 more characters]");
  assert.equal(truncateCodePoints("abc", 3), "abc");
});
