import assert from "node:assert/strict";
import { test } from "node:test";
import { Bm25Index, tokenize } from "../src/memory/bm25.ts";

test("tokenize lowercases, splits on non-word characters and drops stopwords", () => {
  assert.deepEqual(tokenize("The Flaky-Test in CI_runner, v2!"), ["flaky", "test", "ci", "runner", "v2"]);
  assert.deepEqual(tokenize("Größe ÄNDERN"), ["größe", "ändern"]);
});

test("bm25 ranks the document with rarer matching terms first", () => {
  const idx = new Bm25Index();
  idx.add("a", "database migrations must run before tests");
  idx.add("b", "tests are flaky on ci");
  idx.add("c", "tests tests tests");
  idx.add("d", "unrelated document about release notes");
  const hits = idx.search("migrations tests", 10);
  assert.equal(hits[0]!.id, "a", "only doc a matches the rare term 'migrations'");
  assert.deepEqual(
    hits.map((h) => h.id),
    ["a", "c", "b"],
  );
  assert.ok(hits.every((h) => h.score > 0));
  assert.equal(idx.search("release", 10)[0]!.id, "d");
  assert.deepEqual(idx.search("nothing matches this", 5), []);
});

test("bm25 length normalisation favours the shorter document for equal term frequency", () => {
  const idx = new Bm25Index();
  idx.add("long", "cache " + "filler words padding the document out ".repeat(10));
  idx.add("short", "cache invalidation");
  assert.deepEqual(
    idx.search("cache", 2).map((h) => h.id),
    ["short", "long"],
  );
});

test("bm25 ties break by id so results are deterministic regardless of insertion order", () => {
  const a = new Bm25Index();
  const b = new Bm25Index();
  for (const id of ["z", "m", "a"]) a.add(id, "same text here");
  for (const id of ["a", "z", "m"]) b.add(id, "same text here");
  assert.deepEqual(
    a.search("text", 3).map((h) => h.id),
    ["a", "m", "z"],
  );
  assert.deepEqual(a.search("text", 3), b.search("text", 3));
});

test("bm25 respects k and re-adding an id replaces it", () => {
  const idx = new Bm25Index();
  idx.add("x", "alpha");
  idx.add("y", "alpha beta");
  assert.equal(idx.search("alpha", 1).length, 1);
  idx.add("x", "gamma");
  assert.deepEqual(
    idx.search("alpha", 5).map((h) => h.id),
    ["y"],
  );
  assert.equal(idx.size, 2);
});

test("bm25 index round-trips through JSON", () => {
  const idx = new Bm25Index();
  idx.add("1", "persisted index of episodes");
  idx.add("2", "another episode about timeouts");
  const back = Bm25Index.fromJSON(JSON.parse(JSON.stringify(idx.toJSON())));
  assert.deepEqual(back.search("episode timeouts", 5), idx.search("episode timeouts", 5));
});
