import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCents } from "../src/money.js";
import { formatPrice } from "../src/price.js";

test("formatCents pads cents", () => {
  assert.equal(formatCents(5), "0.05");
  assert.equal(formatCents(1234), "12.34");
  assert.equal(formatCents(100), "1.00");
});

test("formatPrice", () => {
  assert.equal(formatPrice(1234, "EUR"), "EUR 12.34");
  assert.equal(formatPrice(7, "USD"), "USD 0.07");
});
