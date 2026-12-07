#!/usr/bin/env node
// Mirror the research citations gate, plus a numbers check:
// - every [cN] marker names a known claim id;
// - every paragraph with a digit (outside markers), other than headings and
//   "open question" bullets, carries at least one marker;
// - (grounding.numbers) every number in a paragraph appears in a claim it cites.
// Usage: node cite-check.mjs <report.md> <claims.json>
//   claims.json: [{"id":"c1","text":"..."}] (copy of case.claims)
// Exit 0 when clean; one problem per line and exit 1 otherwise.
import { readFileSync } from "node:fs";

const [reportPath, claimsPath] = process.argv.slice(2);
if (!reportPath || !claimsPath) {
  console.error("usage: cite-check.mjs <report.md> <claims.json>");
  process.exit(2);
}
const report = readFileSync(reportPath, "utf8");
const claims = new Map(JSON.parse(readFileSync(claimsPath, "utf8")).map((c) => [c.id, c.text]));
const problems = [];
for (const m of report.matchAll(/\[(c\d+)\]/g)) if (!claims.has(m[1])) problems.push(`unknown claim marker [${m[1]}]`);
const nums = (s) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((x) => x.replace(/,(?=\d{3}(?!\d))/g, ""));
for (const para of report.split(/\n\s*\n/)) {
  const p = para.trim();
  if (!p || p.startsWith("#") || /^[-*]\s*open question/i.test(p)) continue;
  const bare = p.replace(/\[c\d+\]/g, "");
  const cited = [...p.matchAll(/\[(c\d+)\]/g)].map((m) => m[1]);
  if (/\d/.test(bare) && cited.length === 0) problems.push(`uncited factual paragraph: "${p.slice(0, 80)}..."`);
  const pool = new Set(cited.flatMap((id) => nums(claims.get(id) ?? "")));
  for (const n of new Set(nums(bare))) if (cited.length && !pool.has(n)) problems.push(`number ${n} is not in the claims this paragraph cites (${cited.join(", ")})`);
}
for (const p of [...new Set(problems)]) console.log(p);
if (!problems.length) console.log("citations ok");
process.exit(problems.length ? 1 : 0);
