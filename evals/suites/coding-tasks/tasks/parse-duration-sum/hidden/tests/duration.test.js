import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.js";

test("all components count", () => {
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("1h1m1s"), 3661);
});

test("single components", () => {
  assert.equal(parseDuration("45s"), 45);
  assert.equal(parseDuration("2h"), 7200);
  assert.equal(parseDuration("90m"), 5400);
});
