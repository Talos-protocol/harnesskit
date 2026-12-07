import { test } from "node:test";
import assert from "node:assert/strict";
import { add, sub } from "../src/math.js";

test("add returns the sum", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-1, 1), 0);
  assert.equal(add(0, 0), 0);
});

test("sub is unchanged", () => assert.equal(sub(5, 3), 2));
