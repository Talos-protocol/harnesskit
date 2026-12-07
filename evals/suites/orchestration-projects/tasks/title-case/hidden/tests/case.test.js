import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalize } from "../src/case.js";
import { titleCase } from "../src/title.js";

test("capitalize", () => {
  assert.equal(capitalize("hello"), "Hello");
  assert.equal(capitalize("hELLO"), "HELLO");
  assert.equal(capitalize(""), "");
});

test("titleCase", () => {
  assert.equal(titleCase("the quick brown fox"), "The Quick Brown Fox");
  assert.equal(titleCase("a"), "A");
});
