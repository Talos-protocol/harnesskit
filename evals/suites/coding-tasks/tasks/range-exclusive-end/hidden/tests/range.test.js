import { test } from "node:test";
import assert from "node:assert/strict";
import { range } from "../src/range.js";

test("end is exclusive", () => {
  assert.deepEqual(range(0, 3), [0, 1, 2]);
  assert.deepEqual(range(2, 2), []);
  assert.deepEqual(range(0, 10, 3), [0, 3, 6, 9]);
});

test("negative steps", () => {
  assert.deepEqual(range(3, 0, -1), [3, 2, 1]);
  assert.deepEqual(range(10, 0, -4), [10, 6, 2]);
});

test("zero step throws", () => assert.throws(() => range(0, 5, 0), RangeError));
