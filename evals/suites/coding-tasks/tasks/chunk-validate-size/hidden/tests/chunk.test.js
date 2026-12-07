import { test } from "node:test";
import assert from "node:assert/strict";
import { chunk } from "../src/array.js";

test("invalid sizes throw", () => {
  for (const size of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => chunk([1, 2, 3], size), RangeError, String(size));
});

test("valid sizes unchanged", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1], 5), [[1]]);
});
