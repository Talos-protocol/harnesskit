import { test } from "node:test";
import assert from "node:assert/strict";
import { LRUCache } from "../src/cache.js";

test("evicts least recently used", () => {
  const c = new LRUCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("c", 3);
  assert.equal(c.get("a"), undefined);
  assert.equal(c.get("b"), 2);
  assert.equal(c.get("c"), 3);
  assert.equal(c.size, 2);
});

test("get refreshes recency", () => {
  const c = new LRUCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("b"), undefined);
});

test("update does not grow and refreshes", () => {
  const c = new LRUCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("a", 10);
  assert.equal(c.size, 2);
  c.set("c", 3);
  assert.equal(c.get("a"), 10);
  assert.equal(c.get("b"), undefined);
});

test("capacity validation", () => {
  for (const cap of [0, -1, 1.5]) assert.throws(() => new LRUCache(cap), RangeError);
  const one = new LRUCache(1);
  one.set("x", 1).set("y", 2);
  assert.equal(one.get("x"), undefined);
  assert.equal(one.get("y"), 2);
});
