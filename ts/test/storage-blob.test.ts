import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BlobStore, isBlobRef } from "../src/storage/index.ts";

function store() {
  const root = mkdtempSync(join(tmpdir(), "hk-blobs-"));
  return { root, blobs: new BlobStore(root), done: () => rmSync(root, { recursive: true, force: true }) };
}

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

test("storage: put returns sha256:<hex> and lays the blob out as sha256/<2>/<62>", () => {
  const { root, blobs, done } = store();
  const ref = blobs.put("hello world");
  const hex = sha("hello world");
  assert.equal(ref, `sha256:${hex}`);
  assert.ok(isBlobRef(ref));
  const path = join(root, "sha256", hex.slice(0, 2), hex.slice(2));
  assert.equal(readFileSync(path, "utf8"), "hello world");
  assert.equal(blobs.pathOf(ref), path);
  done();
});

test("storage: get round-trips strings and bytes; the same content has one ref", () => {
  const { blobs, done } = store();
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  const r1 = blobs.put(bytes);
  assert.deepEqual(blobs.get(r1), bytes);
  const r2 = blobs.put("héllo ✓");
  assert.equal(new TextDecoder().decode(blobs.get(r2)), "héllo ✓");
  assert.equal(blobs.getText(r2), "héllo ✓");
  assert.equal(blobs.put(new TextEncoder().encode("héllo ✓")), r2, "string and its UTF-8 bytes share a ref");
  done();
});

test("storage: has and get report missing and malformed refs without touching the disk outside root", () => {
  const { blobs, done } = store();
  const missing = `sha256:${sha("never stored")}`;
  assert.equal(blobs.has(missing), false);
  assert.equal(blobs.get(missing), undefined);
  for (const bad of ["sha256:../../etc/passwd", "md5:abcd", "sha256:ABC", "", `sha256:${sha("x")}0`]) {
    assert.equal(isBlobRef(bad), false, bad);
    assert.equal(blobs.has(bad), false, bad);
    assert.equal(blobs.get(bad), undefined, bad);
  }
  done();
});

test("storage: putting the same content twice is a no-op and leaves no temp files", () => {
  const { root, blobs, done } = store();
  const ref = blobs.put("same");
  const path = blobs.pathOf(ref);
  const before = statSync(path).mtimeMs;
  const ino = statSync(path).ino;
  assert.equal(blobs.put("same"), ref);
  assert.equal(statSync(path).ino, ino, "the file was not rewritten");
  assert.equal(statSync(path).mtimeMs, before);
  const dir = join(root, "sha256", ref.slice(7, 9));
  assert.deepEqual(readdirSync(dir), [ref.slice(9)], "only the blob, no temp files");
  done();
});

test("storage: a corrupted blob is detected on read", () => {
  const { blobs, done } = store();
  const ref = blobs.put("original");
  writeFileSync(blobs.pathOf(ref), "tampered");
  assert.throws(() => blobs.get(ref), /corrupt/i);
  done();
});

test("storage: the root is created lazily", () => {
  const root = join(mkdtempSync(join(tmpdir(), "hk-blobs-")), "nested", ".harness", "blobs");
  const blobs = new BlobStore(root);
  assert.equal(existsSync(root), false);
  assert.equal(blobs.has(`sha256:${sha("a")}`), false);
  blobs.put("a");
  assert.equal(existsSync(root), true);
});
