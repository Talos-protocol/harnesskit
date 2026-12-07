#!/usr/bin/env node
// Mirror the triage grounding gate: every impact metric must cite a recorded query
// and a JSON pointer whose number it reports (exact, rounded to the precision shown,
// or a ratio shown as a percent). Usage: node ground-check.mjs <case.json> <decision.json>
// Exit 0 when every metric is grounded; otherwise one failure per line, exit 1.
import { readFileSync } from "node:fs";

const [casePath, decisionPath] = process.argv.slice(2);
if (!casePath || !decisionPath) {
  console.error("usage: ground-check.mjs <case.json> <decision.json>");
  process.exit(2);
}
const kase = JSON.parse(readFileSync(casePath, "utf8"));
const decision = JSON.parse(readFileSync(decisionPath, "utf8"));
const log = new Map((kase.observe?.queries ?? []).map((q) => [q.query_id, q]));
const resolve = (doc, ptr) => {
  let cur = doc;
  for (const t of ptr.replace(/^\//, "").split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, t)) return { found: false };
    cur = cur[t];
  }
  return { found: true, value: cur };
};
const decimals = (v) => {
  const m = /^\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(Math.abs(v).toString());
  return m ? Math.max(0, (m[1]?.length ?? 0) - Number(m[2] ?? 0)) : 0;
};
const faithful = (c, a) => {
  const d = Math.abs(c - a);
  const noise = 1e-9 * Math.max(1, Math.abs(a));
  if (d <= noise) return true;
  return c !== 0 && d <= 0.5 * 10 ** -decimals(c) + noise && d <= 0.05 * Math.abs(a);
};
const failures = [];
for (const m of decision.impact?.metrics ?? []) {
  const label = `${m.name}=${m.value}${m.unit ? ` ${m.unit}` : ""}`;
  const q = log.get(m.query_id);
  if (!q) { failures.push(`${label}: unknown query_id ${m.query_id} (recorded: ${[...log.keys()].join(", ") || "none"})`); continue; }
  const ptr = (m.field ?? "").trim();
  if (!ptr) { failures.push(`${label}: no field`); continue; }
  const r = resolve(q.result, ptr.startsWith("/") ? ptr : `/${ptr}`);
  if (!r.found || typeof r.value !== "number") { failures.push(`${label}: ${ptr} is not a number in ${m.query_id}`); continue; }
  const metric = typeof q.query?.metric === "string" ? q.query.metric : null;
  const named = metric && m.name.startsWith(`${metric}.`) ? m.name.slice(metric.length + 1) : null;
  if (named && /^[\w-]+$/.test(named) && named !== ptr.split("/").at(-1)) { failures.push(`${label}: name says ${named}, field is ${ptr}`); continue; }
  const pctField = /(?:pct|percent|percentage)$/i.test(ptr.split("/").at(-1)) || (metric && /(?:pct|percent|percentage)$/i.test(metric));
  const u = (m.unit ?? "").trim();
  const want = /^(?:%|percent|percentage|pct)$/i.test(u) && !pctField ? r.value * 100 : /^(?:ratio|fraction|proportion)$/i.test(u) && pctField ? r.value / 100 : r.value;
  if (!faithful(m.value, want)) failures.push(`${label}: ${ptr} of ${m.query_id} is ${r.value}`);
}
for (const f of failures) console.log(f);
if (!failures.length) console.log(`grounded: ${(decision.impact?.metrics ?? []).length} metric(s)`);
process.exit(failures.length ? 1 : 0);
