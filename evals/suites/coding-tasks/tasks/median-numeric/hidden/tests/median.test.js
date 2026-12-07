import { test } from "node:test";
import assert from "node:assert/strict";
import { mean, median } from "../src/stats.js";

test("even length averages the middle pair", () => {
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([4, 1]), 2.5);
});

test("numeric sort", () => {
  assert.equal(median([10, 9, 2]), 9);
  assert.equal(median([100, 25, 3, 40, 5]), 25);
});

test("empty throws", () => assert.throws(() => median([]), RangeError));

test("input not mutated", () => {
  const xs = [3, 1, 2];
  median(xs);
  assert.deepEqual(xs, [3, 1, 2]);
});

test("mean unchanged", () => assert.equal(mean([1, 2, 3]), 2));
