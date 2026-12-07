#!/usr/bin/env node
// Mirror of the server gates in ts/src/verify/citations.ts, dependency-free:
// - research.citations: every [cN] marker names a known claim id, and every
//   paragraph with a digit (outside markers), other than headings and
//   "open question" bullets, carries at least one marker;
// - grounding.numbers: every number in a paragraph that cites claims comes from
//   what it cites: a cited claim's text, its evidence quotes, the question, or a
//   difference, sum, ratio or percent change of two cited numbers, at the
//   precision written ("33%" matches 33.33, "33.0%" does not).
// Usage: node cite-check.mjs <report.md> <claims.json> [--question <text> | --question-file <path>]
//   claims.json: [{"id":"c1","text":"...","evidence":[{"quote":"..."}]}] (a copy of case.claims),
//   or the case file itself ({"question": "...", "claims": [...]}).
// Exit 0 when clean ("citations ok"); one problem per line and exit 1 otherwise; 2 on bad usage.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const positional = [];
let question;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--question") question = args[++i] ?? "";
  else if (args[i] === "--question-file") question = readFileSync(args[++i] ?? "", "utf8");
  else positional.push(args[i]);
}
const [reportPath, claimsPath] = positional;
if (!reportPath || !claimsPath) {
  console.error("usage: cite-check.mjs <report.md> <claims.json> [--question <text> | --question-file <path>]");
  process.exit(2);
}
const report = readFileSync(reportPath, "utf8");
const raw = JSON.parse(readFileSync(claimsPath, "utf8"));
const list = Array.isArray(raw) ? raw : (raw?.claims ?? []);
if (question === undefined && typeof raw?.question === "string") question = raw.question;
const claims = new Map(list.map((c) => [c.id, c.text ?? ""]));
const evidence = new Map(list.map((c) => [c.id, (c.evidence ?? []).map((e) => (typeof e === "string" ? e : (e?.quote ?? "")))]));

const MARKER = /\[(c\d+)\]/g;
const nums = (s) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((x) => x.replace(/,(?=\d{3}(?!\d))/g, ""));
const skip = (p) => !p || p.startsWith("#") || /^[-*]\s*open question/i.test(p);

// Difference, sum, ratio and percent change of every ordered pair.
function derived(pool) {
  const out = [];
  for (const a of pool)
    for (const b of pool) {
      if (a === b) continue;
      out.push(Math.abs(a - b), a + b);
      if (b !== 0) out.push(a / b, ((a - b) / b) * 100, Math.abs(((a - b) / b) * 100));
    }
  return out;
}
const matchesAt = (text, x) => {
  const decimals = text.includes(".") ? text.split(".")[1].length : 0;
  return Math.abs(Number(text) - x) < 0.5 * 10 ** -decimals + 1e-9;
};

const problems = [];
// research.citations
for (const m of report.matchAll(MARKER)) if (!claims.has(m[1])) problems.push(`unknown claim marker [${m[1]}]`);
for (const para of report.split(/\n\s*\n/)) {
  const p = para.trim();
  if (skip(p)) continue;
  if (/\d/.test(p.replace(MARKER, "")) && !/\[c\d+\]/.test(p)) problems.push(`uncited factual paragraph: "${p.slice(0, 80)}…"`);
}
// grounding.numbers
const given = new Set(nums(question ?? ""));
for (const para of report.split(/\n\s*\n/)) {
  const p = para.trim();
  if (skip(p)) continue;
  const cited = [...new Set([...p.matchAll(MARKER)].map((m) => m[1]))];
  if (cited.length === 0) continue;
  const texts = cited.flatMap((id) => [claims.get(id) ?? "", ...(evidence.get(id) ?? [])]);
  const pool = new Set([...texts.flatMap(nums), ...given]);
  const derivable = derived([...new Set(texts.flatMap(nums).map(Number))].filter(Number.isFinite));
  for (const n of new Set(nums(p.replace(MARKER, "")))) {
    if (pool.has(n) || derivable.some((x) => matchesAt(n, x))) continue;
    problems.push(`number ${n} is not in the claims this paragraph cites (${cited.join(", ")})`);
  }
}
const unique = [...new Set(problems)];
for (const p of unique) console.log(p);
if (!unique.length) console.log("citations ok");
process.exit(unique.length ? 1 : 0);
