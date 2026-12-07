/**
 * Grounded numbers (verify, gate `grounding.numbers`): every number a phase
 * reports must trace to a recorded query result. Moved from the triage
 * recipe's observability module, which re-exports it.
 */

/** A recorded query and its result, as the observability tools journal them (`query_id` is the durable activity key). */
export type QueryRecord = { query_id: string; query: Record<string, unknown>; result: Record<string, unknown> };

/** An impact number as the classify phase reports it. `field` is a JSON pointer (RFC 6901) into the cited query's `result`. */
export type MetricClaim = { name: string; value: number; unit?: string; query_id: string; field?: string };

/** Resolve a JSON pointer (RFC 6901). A pointer without a leading `/` is read as if it had one. */
export function resolvePointer(doc: unknown, pointer: string): { found: true; value: unknown } | { found: false } {
  const p = pointer.trim();
  if (p === "") return { found: true, value: doc };
  const tokens = (p.startsWith("/") ? p.slice(1) : p).split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = doc;
  for (const t of tokens) {
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(t) || Number(t) >= cur.length) return { found: false };
      cur = cur[Number(t)];
    } else if (cur !== null && typeof cur === "object" && Object.hasOwn(cur, t)) {
      cur = (cur as Record<string, unknown>)[t];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: cur };
}

/** Pointers to every numeric leaf, for feedback. */
export function numericPointers(doc: unknown, prefix = "", out: string[] = []): string[] {
  if (typeof doc === "number") out.push(prefix);
  else if (Array.isArray(doc)) doc.forEach((x, i) => numericPointers(x, `${prefix}/${i}`, out));
  else if (doc !== null && typeof doc === "object") {
    for (const [k, v] of Object.entries(doc)) numericPointers(v, `${prefix}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`, out);
  }
  return out;
}

const PERCENT_UNIT = /^(?:%|percent|percentage|pct)$/i;
const RATIO_UNIT = /^(?:ratio|fraction|proportion)$/i;
const PERCENT_FIELD = /(?:pct|percent|percentage)$/i;
/** Rounding may drop digits, not meaning: the shown value must stay within this relative error. */
const MAX_ROUNDING_ERROR = 0.05;

/** Decimal places the claimed value shows (0.2 → 1, 1187.3 → 1, 1e-7 → 7). */
function decimals(v: number): number {
  const m = /^\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(Math.abs(v).toString());
  if (!m) return 0;
  return Math.max(0, (m[1]?.length ?? 0) - Number(m[2] ?? 0));
}

/**
 * Does `claimed` faithfully report `actual`? Equal up to float noise, or
 * `actual` rounded to the precision `claimed` shows (within half a unit of its
 * last decimal place), as long as rounding keeps it within 5% and does not
 * turn a non-zero value into zero.
 */
export function faithfulTo(claimed: number, actual: number): boolean {
  if (!Number.isFinite(claimed) || !Number.isFinite(actual)) return false;
  const diff = Math.abs(claimed - actual);
  const noise = 1e-9 * Math.max(1, Math.abs(actual));
  if (diff <= noise) return true;
  if (claimed === 0) return false;
  return diff <= 0.5 * 10 ** -decimals(claimed) + noise && diff <= MAX_ROUNDING_ERROR * Math.abs(actual);
}

/**
 * Unit-preserving, except ratio ↔ percent: a percent claim about a ratio field
 * is compared with the field × 100, a ratio claim about a percent field (its
 * key or the queried metric is named `…pct` / `…percent`) with the field ÷ 100.
 * Any other unit must already be the field's own.
 */
function expectedIn(unit: string | undefined, pointer: string, metric: string | null, actual: number): { value: number; note: string } {
  const u = (unit ?? "").trim();
  const percentField = PERCENT_FIELD.test(pointer.split("/").at(-1) ?? "") || (metric !== null && PERCENT_FIELD.test(metric));
  if (PERCENT_UNIT.test(u) && !percentField) return { value: actual * 100, note: ` (${round(actual * 100)} as a percent)` };
  if (RATIO_UNIT.test(u) && percentField) return { value: actual / 100, note: ` (${round(actual / 100)} as a ratio)` };
  return { value: actual, note: "" };
}

/**
 * Grounding gate (E9). Every reported metric must cite a recorded query by
 * `query_id` and a `field` (JSON pointer into that query's result), and its
 * value must be the number at that pointer: exact, rounded to the precision
 * shown, or a ratio shown as a percent. A claim named `<metric>.<key>` after the
 * cited query's metric must point at `<key>`. Returns one message per failure.
 */
export function groundingFailures(metrics: MetricClaim[], log: Map<string, QueryRecord>): string[] {
  const failures: string[] = [];
  for (const m of metrics) {
    const label = `${m.name}=${m.value}${m.unit ? ` ${m.unit}` : ""}`;
    const q = log.get(m.query_id);
    if (!q) {
      failures.push(`${label}: cites unknown query_id ${m.query_id} (${log.size ? `recorded: ${[...log.keys()].join(", ")}` : "no queries were recorded"})`);
      continue;
    }
    const hint = `numeric fields of ${m.query_id}: ${numericPointers(q.result).slice(0, 20).join(", ") || "(none)"}`;
    const raw = typeof m.field === "string" ? m.field.trim() : "";
    if (raw === "") {
      failures.push(`${label}: no field; give the JSON pointer of the value in the result of ${m.query_id} (${hint})`);
      continue;
    }
    const pointer = raw.startsWith("/") ? raw : `/${raw}`;
    const r = resolvePointer(q.result, pointer);
    if (!r.found) {
      failures.push(`${label}: field ${pointer} does not exist in the result of ${m.query_id} (${hint})`);
      continue;
    }
    if (typeof r.value !== "number") {
      failures.push(`${label}: field ${pointer} of ${m.query_id} is ${JSON.stringify(r.value)}, not a number`);
      continue;
    }
    const metric = typeof q.query["metric"] === "string" ? q.query["metric"] : null;
    const named = metric && m.name.startsWith(`${metric}.`) ? m.name.slice(metric.length + 1) : null;
    if (named && /^[\w-]+$/.test(named) && named !== pointer.split("/").at(-1)) {
      failures.push(`${label}: the name says ${named} but the field is ${pointer} of ${m.query_id}`);
      continue;
    }
    const want = expectedIn(m.unit, pointer, metric, r.value);
    if (!faithfulTo(m.value, want.value)) {
      failures.push(`${label}: ${pointer} of ${m.query_id} is ${r.value}${want.note}; ${m.value} is neither that value nor that value rounded to the precision shown`);
    }
  }
  return failures;
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;
