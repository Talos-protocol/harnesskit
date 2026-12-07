import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenize } from "../src/tokenize.js";
import { evaluate } from "../src/evaluate.js";
import { calc } from "../src/calc.js";

test("tokenize", () => assert.deepEqual(tokenize("12 + 3.5*2"), [12, "+", 3.5, "*", 2]));
test("evaluate precedence", () => assert.equal(evaluate([1, "+", 2, "*", 3]), 7));
test("calc", () => {
  assert.equal(calc("1 + 2 * 3"), 7);
  assert.equal(calc("10 / 4 - 1"), 1.5);
  assert.equal(calc("2*3+4"), 10);
  assert.equal(calc("8 - 2 - 1"), 5);
});
