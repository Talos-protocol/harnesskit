import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slug.js";
import { routeFor } from "../src/routes.js";
import { isValidId } from "../src/ids.js";

test("slugify", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("  --a--  "), "a");
});

test("routeFor", () => assert.equal(routeFor("Ship It: v2", 42), "/posts/42-ship-it-v2"));

test("isValidId", () => {
  assert.equal(isValidId(1), true);
  for (const bad of [0, -1, 1.5, "1", NaN]) assert.equal(isValidId(bad), false, String(bad));
});
