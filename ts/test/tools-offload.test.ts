import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BlobStore } from "../src/storage/index.ts";
import { artifactReadTool, defineTool, offloadOutput, parseHandle, withOffload } from "../src/tools/index.ts";

const ctx = { key: "run:1" };

function blobs() {
  const root = mkdtempSync(join(tmpdir(), "hk-offload-"));
  return { store: new BlobStore(root), done: () => rmSync(root, { recursive: true, force: true }) };
}

const big = Array.from({ length: 2000 }, (_, i) => `line ${String(i).padStart(4, "0")}: ${"x".repeat(20)}`).join("\n");

test("offload: small outputs pass through unchanged", () => {
  const { store, done } = blobs();
  const out = { content: "short", is_error: true };
  assert.deepEqual(offloadOutput(out, store, { maxChars: 100 }), out);
  done();
});

test("offload: a large output becomes head + tail + handle, and artifact_read round-trips it", async () => {
  const { store, done } = blobs();
  const out = offloadOutput({ content: big }, store, { maxChars: 1000 });
  assert.ok(out.content.length <= 1300, `model-visible output stays near maxChars (got ${out.content.length})`);
  assert.ok(out.content.startsWith("line 0000:"), "head kept");
  assert.ok(out.content.trimEnd().endsWith(big.slice(-30)), "tail kept");
  const handle = parseHandle(out.content);
  assert.match(handle ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.match(out.content, /handle: sha256:[0-9a-f]{64}/);
  assert.equal(store.getText(handle!), big, "the full output is stored");

  // Same content, same handle: offloading is deterministic under replay.
  assert.equal(offloadOutput({ content: big }, store, { maxChars: 1000 }).content, out.content);

  // Page through the whole artifact with artifact_read and reassemble it.
  const read = artifactReadTool(store);
  assert.equal(read.spec.name, "artifact_read");
  assert.equal(read.spec.effect, "pure");
  let offset = 0;
  let rebuilt = "";
  for (let i = 0; i < 100; i++) {
    const r = await read.run({ handle: handle!, offset, length: 5000 }, ctx);
    assert.equal(r.is_error, undefined);
    const m = /^\[artifact sha256:[0-9a-f]+ chars (\d+)-(\d+) of (\d+)\]\n/.exec(r.content);
    assert.ok(m, r.content.slice(0, 120));
    const body = r.content.slice(m[0].length).replace(/\n\[more: .*\]$/, "");
    rebuilt += body;
    offset = Number(m[2]);
    if (offset >= Number(m[3])) break;
  }
  assert.equal(rebuilt, big);
  done();
});

test("offload: artifact_read errors name the fix", async () => {
  const { store, done } = blobs();
  const read = artifactReadTool(store);
  const bad = await read.run({ handle: "not-a-handle" }, ctx);
  assert.equal(bad.is_error, true);
  assert.match(bad.content, /Fix: .*handle: sha256:/s);
  const missing = await read.run({ handle: `sha256:${"0".repeat(64)}` }, ctx);
  assert.equal(missing.is_error, true);
  assert.match(missing.content, /No artifact/);
  const ref = store.put("abc");
  const past = await read.run({ handle: ref, offset: 10 }, ctx);
  assert.equal(past.is_error, true);
  assert.match(past.content, /offset 10 is past the end .*3 characters/s);
  done();
});

test("offload: withOffload wraps a tool so its large results are offloaded inside the tool call", async () => {
  const { store, done } = blobs();
  const t = defineTool<{ n: number }>({
    name: "demo_log_dump",
    description: "Dump a log.",
    input: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    effect: "pure",
    async run() {
      return big;
    },
  });
  const wrapped = withOffload(t, store, { maxChars: 2000 });
  assert.equal(wrapped.spec, t.spec);
  const r = await wrapped.run({ n: 1 }, ctx);
  assert.ok(r.content.length < 2500);
  assert.equal(store.getText(parseHandle(r.content)!), big);
  done();
});
