import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTax } from "../src/tax.js";
import { invoiceTotal } from "../src/invoice.js";

test("computeTax rounds to cents", () => {
  assert.equal(computeTax(100, 0.2), 20);
  assert.equal(computeTax(19.99, 0.0825), 1.65);
  assert.equal(computeTax(0, 0.2), 0);
});

test("invoiceTotal unchanged", () => {
  assert.equal(invoiceTotal([{ qty: 2, price: 10 }], 0.1), 22);
  assert.equal(invoiceTotal([{ qty: 3, price: 6.66 }, { qty: 1, price: 0.01 }], 0.0825), 21.64);
  assert.equal(invoiceTotal([], 0.2), 0);
});
