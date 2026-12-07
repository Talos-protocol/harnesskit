import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalize, slugify } from "../src/strings.js";

test("example", () => assert.equal(slugify("  Héllo, World!  "), "hello-world"));
test("accents", () => assert.equal(slugify("Crème Brûlée"), "creme-brulee"));
test("runs collapse", () => assert.equal(slugify("a  --  b"), "a-b"));
test("digits kept", () => assert.equal(slugify("100% Pure"), "100-pure"));
test("empty", () => assert.equal(slugify("!!!"), ""));
test("capitalize unchanged", () => assert.equal(capitalize("abc"), "Abc"));
