import { test } from "node:test";
import assert from "node:assert/strict";
import { multiply } from "../src/ops.js";
import { square } from "../src/square.js";

test("multiply", () => {
  assert.equal(multiply(3, 4), 12);
  assert.equal(multiply(-2, 5), -10);
});

test("square", () => {
  assert.equal(square(5), 25);
  assert.equal(square(-3), 9);
});
