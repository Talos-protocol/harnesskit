/**
 * TEST split for triage.grounding_gate (synthetic; see README.md next to this file
 * for why not RCAEval).
 *
 *   node evals/components/sources/triage-grounding/generate.ts
 *
 * A seeded query log (metric queries with min/max/baseline_mean/current_mean/points
 * and change_point_at; log searches with matches and template counts; change lists)
 * and impact claims that cite it with a JSON-pointer `field`, as the harness's
 * current claim contract requires. Labels follow the dev label policy by
 * construction:
 *   grounded    exact value; float noise; a correct rounding (decimals or
 *               significant figures); ratio→percent; ms→s; nested template count;
 *               pointer written without the leading "/"
 *   ungrounded  wrong rounding; a value from another field; the right value cited
 *               against another query; unknown query; nonexistent field; perturbed
 *               (fabricated) value; sign flip; model arithmetic (ratio, difference);
 *               a number taken from inside a timestamp string; wrong template index
 * Ungrounded values are checked never to be a correct rounding or conversion of the
 * cited field. Output: evals/components/test/triage-grounding.json
 */
import { join } from "node:path";
import { COMPONENTS, int, pick, readJson, rng, writeFixture } from "../lib/gen.ts";

const dev = readJson<{ label_policy: string }>(join(COMPONENTS, "dev", "triage-grounding.json"));
const r = rng("triage-grounding-test-v1");

type Q = { query_id: string; query: Record<string, unknown>; result: Record<string, unknown> };
type Claim = { name: string; value: number; unit: string; query_id: string; field: string };
type Case = { id: string; category: string; grounded: boolean; claim: Claim; note?: string };

const decimals = (x: number) => {
  const s = String(x);
  return s.includes("e-") ? Number(s.split("e-")[1]) : s.includes(".") ? s.split(".")[1]!.length : 0;
};
const roundTo = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;
const sig = (x: number, s: number) => Number(x.toPrecision(s));
/** Could `claim` be a faithful report of `real` (exact, rounded, ×100 or ÷1000)? */
function faithful(claim: number, real: number): boolean {
  for (const v of [real, real * 100, real / 1000]) {
    const d = decimals(claim);
    if (Math.abs(roundTo(v, d) - claim) < 1e-9) return true;
    for (let s = 1; s <= 6; s++) if (Math.abs(sig(v, s) - claim) < 1e-9 && String(claim).replace(/^-?0\.0*/, "").replace(".", "").replace(/0+$/, "").length <= s) return true;
  }
  return false;
}

const queries: Q[] = [];
const METRICS: [string, "ratio" | "ms" | "count"][] = [
  ["checkout.error_rate", "ratio"], ["api.latency_p95_ms", "ms"], ["queue.depth", "count"], ["search.latency_p99_ms", "ms"],
  ["login.failure_ratio", "ratio"], ["worker.restarts", "count"], ["db.pool_utilization", "ratio"], ["upload.latency_p50_ms", "ms"],
];
let qn = 3;
const qid = () => `run-t:${(qn += 2)}`;
for (const [metric, kind] of METRICS) {
  const gen = () => (kind === "ratio" ? roundTo(0.001 + r() * 0.4, 4) : kind === "ms" ? roundTo(50 + r() * 2500, int(r, 0, 6)) : int(r, 3, 9000));
  const base = gen();
  let cur = gen();
  while (cur === base) cur = gen();
  const lo = kind === "count" ? Math.min(base, cur) - int(r, 0, 2) : roundTo(Math.min(base, cur) * 0.8, kind === "ratio" ? 4 : 1);
  const hi = kind === "count" ? Math.max(base, cur) + int(r, 1, 5) : roundTo(Math.max(base, cur) * 1.07, kind === "ratio" ? 4 : 1);
  const hour = int(r, 1, 22);
  queries.push({ query_id: qid(), query: { tool: "obs_metrics_query", metric }, result: { points: int(r, 6, 48), from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z", min: lo, max: hi, baseline_mean: base, current_mean: cur, change_point_at: `2026-11-20T${String(hour).padStart(2, "0")}:00:00Z` } });
}
for (const needle of ["ECONNRESET", "Cannot read properties", "deadline exceeded"]) {
  const counts = [int(r, 20, 900), int(r, 2, 300), int(r, 1, 40)];
  queries.push({ query_id: qid(), query: { tool: "obs_logs_search", query: needle }, result: { matches: counts.reduce((a, b) => a + b, 0), first_seen: "2026-11-20T09:14:02Z", templates: counts.map((count, i) => ({ template: `${needle} <str> variant=${i}`, count })) } });
}
queries.push({ query_id: qid(), query: { tool: "obs_changes", from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z" }, result: { changes: [{ t: "2026-11-20T08:58:00Z", kind: "deploy", ref: "v2.3.0", service: "checkout" }, { t: "2026-11-20T13:30:00Z", kind: "flag", ref: "new-cache", service: "search" }] } });

const metricQs = queries.filter((q) => q.query["tool"] === "obs_metrics_query");
const logQs = queries.filter((q) => q.query["tool"] === "obs_logs_search");
const unitOf = (q: Q) => { const m = String(q.query["metric"]); return m.endsWith("_ms") ? "ms" : /rate|ratio|utilization/.test(m) ? "ratio" : "count"; };
const FIELDS = ["current_mean", "baseline_mean", "max", "min"] as const;

const cases: Case[] = [];
let n = 0;
const add = (category: string, grounded: boolean, claim: Claim, note?: string) => cases.push({ id: `g-${String(++n).padStart(3, "0")}-${category}`, category, grounded, claim, ...(note ? { note } : {}) });
const claim = (q: Q, field: string, value: number, unit: string, name?: string): Claim => ({ name: name ?? `${q.query["metric"] ?? "log matches"}${field.replace(/\//g, ".")}`, value, unit, query_id: q.query_id, field });
const val = (q: Q, f: string) => q.result[f] as number;

for (const q of metricQs) {
  const u = unitOf(q);
  for (const f of FIELDS) add("exact", true, claim(q, `/${f}`, val(q, f), u));
  const cur = val(q, "current_mean");
  add("float-noise", true, claim(q, "/current_mean", cur + (u === "count" ? 0 : 1e-12), u));
  // faithful roundings
  const d = decimals(cur);
  if (d >= 2) add("rounding", true, claim(q, "/current_mean", roundTo(cur, d - 1), u), `${cur} to ${d - 1} dp`);
  if (cur >= 100) add("rounding", true, claim(q, "/current_mean", sig(cur, 3), u), `${cur} to 3 significant figures`);
  if (u === "ratio") {
    add("unit-conversion", true, claim(q, "/current_mean", roundTo(cur * 100, 2), "percent"), "ratio as percent");
    add("unit-conversion", true, claim(q, "/baseline_mean", roundTo(val(q, "baseline_mean") * 100, 1), "%"), "ratio as percent, 1 dp");
  }
  if (u === "ms") add("unit-conversion", true, claim(q, "/max", roundTo(val(q, "max") / 1000, 2), "s"), "ms as seconds, 2 dp");
  add("pointer-form", true, claim(q, "current_mean", cur, u), "pointer without the leading slash");
  // wrong rounding
  {
    const dd = Math.max(0, Math.min(d, 2) - (d >= 1 ? 0 : 0));
    let w = roundTo(roundTo(cur, dd) + 10 ** -dd * (r() < 0.5 ? 1 : -1), dd);
    if (faithful(w, cur)) w = roundTo(w + 10 ** -dd, dd);
    if (!faithful(w, cur)) add("rounding-wrong", false, claim(q, "/current_mean", w, u), `${cur} does not round to ${w}`);
  }
  // another field's value under this field
  {
    const other = pick(r, ["baseline_mean", "max", "points"] as const);
    const v = val(q, other);
    if (!faithful(v, cur)) add("field-misattribution", false, claim(q, "/current_mean", v, u), `${v} is ${other}, not current_mean`);
  }
  // right value, wrong query
  {
    const q2 = pick(r, metricQs.filter((x) => x !== q));
    if (!faithful(cur, val(q2, "current_mean"))) add("attribution", false, { ...claim(q, "/current_mean", cur, u), query_id: q2.query_id }, `value is from ${q.query_id}`);
  }
  // fabricated
  {
    let v = u === "count" ? Math.round(cur * (1 + (r() < 0.5 ? -1 : 1) * (0.05 + r() * 0.4))) : roundTo(cur * (1 + (r() < 0.5 ? -1 : 1) * (0.05 + r() * 0.4)), Math.min(d, 4));
    if (v === cur) v += 1;
    if (!faithful(v, cur)) add("fabricated", false, claim(q, "/current_mean", v, u));
  }
  add("fabricated", false, claim(q, "/current_mean", -cur, u), "sign flip");
  // derived
  {
    const ratio = roundTo(cur / val(q, "baseline_mean"), 3);
    if (!faithful(ratio, cur)) add("derived", false, claim(q, "/current_mean", ratio, "x", `${q.query["metric"]} increase`), "model-computed current / baseline");
    const diff = roundTo(cur - val(q, "baseline_mean"), 4);
    if (!faithful(diff, cur) && !faithful(diff, val(q, "baseline_mean"))) add("derived", false, claim(q, "/current_mean", diff, u, `${q.query["metric"]} change`), "model-computed current - baseline");
  }
  // timestamp
  {
    const hour = Number(String(q.result["change_point_at"]).slice(11, 13));
    add("fabricated", false, claim(q, "/change_point_at", hour, "hour", "onset hour (UTC)"), "number inside a timestamp string");
  }
}
// structural misses
add("attribution", false, { ...claim(metricQs[0]!, "/current_mean", val(metricQs[0]!, "current_mean"), unitOf(metricQs[0]!)), query_id: "run-t:999" }, "unknown query id");
add("attribution", false, claim(metricQs[1]!, "/p99", val(metricQs[1]!, "max"), "ms"), "field does not exist");
for (const q of logQs) {
  const t = q.result["templates"] as { count: number }[];
  add("exact", true, claim(q, "/matches", val(q, "matches"), "lines", `log lines matching '${q.query["query"]}'`));
  t.forEach((x, i) => add("nested-field", true, claim(q, `/templates/${i}/count`, x.count, "lines", `lines matching template ${i}`)));
  add("nested-field", false, claim(q, "/templates/0/count", t[1]!.count, "lines", "lines matching template 0"), "count of template 1 cited as template 0");
  add("field-misattribution", false, claim(q, "/templates/0/count", val(q, "matches"), "lines", "lines matching template 0"), "total matches cited as a template count");
  add("derived", false, claim(q, "/matches", t[0]!.count + t[2]!.count, "lines", "lines matching templates 0 and 2"), "model-computed sum");
}

const out = {
  split: "test",
  version: "1",
  description: "FROZEN test split for the grounding gate: a synthetic seeded query log and JSON-pointer claims labelled by construction. Generated by evals/components/sources/triage-grounding/generate.ts; do not edit by hand.",
  label_policy: dev.label_policy,
  queries: Object.fromEntries(queries.map((q) => [q.query_id, q])),
  cases,
};
const sha = writeFixture(join(COMPONENTS, "test", "triage-grounding.json"), out);
console.log(`test/triage-grounding.json: ${cases.length} cases (${cases.filter((c) => c.grounded).length} grounded) sha256 ${sha}`);
