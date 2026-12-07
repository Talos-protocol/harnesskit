#!/usr/bin/env node
// Mirror the research quote check: each quote must occur verbatim in the source text,
// ignoring only case, whitespace and typography (curly quotes, dashes, the ellipsis
// character, zero-width characters), wrapping quote marks and trailing punctuation.
// Also warns when the claim's numbers are absent from its quotes (the relevance floor).
// Usage: node quote-check.mjs <source.txt> <claim> <quote> [<quote>...]
// Exit 0 when every quote is found; 1 otherwise.
import { readFileSync } from "node:fs";

const [src, claim, ...quotes] = process.argv.slice(2);
if (!src || claim === undefined || quotes.length === 0) {
  console.error("usage: quote-check.mjs <source.txt> <claim> <quote> [<quote>...]");
  process.exit(2);
}
const typography = (s) =>
  s
    .normalize("NFC")
    .replace(/[​-‍⁠﻿­]/g, "")
    .replace(/[‘’‚‛′ʼ]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−﹘﹣－]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ");
const norm = (s) => typography(s).replace(/ ?-+ ?/g, "-").toLowerCase().trim();
const normQuote = (q) => norm(q).replace(/^["']+|["']+$/g, "").replace(/[.,;:!?]+$/, "").trim();

const text = norm(readFileSync(src, "utf8"));
let bad = 0;
for (const q of quotes) {
  const n = normQuote(q);
  const len = q.trim().length;
  if (!n) { console.log(`EMPTY: ${JSON.stringify(q)}`); bad++; continue; }
  if (text.includes(n)) console.log(`FOUND (${len} chars)${len < 10 || len > 300 ? " WARNING: keep quotes 10-300 chars" : ""}: ${q.slice(0, 80)}`);
  else { console.log(`NOT FOUND: ${q.slice(0, 120)}`); bad++; }
}
const nums = (s) => (typography(s).match(/\d+(?:[.,:/-]\d+)*/g) ?? []).map((x) => x.replace(/,(?=\d{3}(?!\d))/g, ""));
const quoted = new Set(quotes.flatMap(nums));
const claimNums = nums(claim);
if (claimNums.length && !claimNums.some((n) => quoted.has(n))) console.log(`WARNING: none of the claim's numbers (${claimNums.join(", ")}) appear in its quotes; the relevance check will reject it`);
process.exit(bad ? 1 : 0);
