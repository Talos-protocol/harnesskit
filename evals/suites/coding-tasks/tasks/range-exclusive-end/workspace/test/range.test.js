import { test } from "node:test";
import assert from "node:assert/strict";
import { range } from "../src/range.js";

test("returns an array", () => assert.ok(Array.isArray(range(0, 1))));
