import { test } from "node:test";
import assert from "node:assert/strict";
import { Cache } from "../src/cache.js";

test("cache", () => assert.equal(new Cache().set("a", 1).get("a"), 1));
