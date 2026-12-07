import { test } from "node:test";
import assert from "node:assert/strict";
import { invoiceTotal } from "../src/invoice.js";

test("total", () => assert.equal(invoiceTotal([{ qty: 2, price: 10 }], 0.1), 22));
