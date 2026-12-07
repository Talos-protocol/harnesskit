import { test } from "node:test";
import assert from "node:assert/strict";
import { sub } from "../src/math.js";

test("sub", () => assert.equal(sub(5, 3), 2));
