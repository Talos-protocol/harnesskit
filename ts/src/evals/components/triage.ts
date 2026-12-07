import { fingerprint, similarity, textCorpus } from "../../harnesses/triage/fingerprint.ts";
import { groundingFailures, type MetricClaim, type QueryRecord } from "../../harnesses/triage/observability.ts";
import { confusion } from "../stats.ts";
import { byCategory, classification, fixtureSplit, header, loadFixtures, type CaseOutcome, type ComponentEval, type ComponentResult } from "./types.ts";

type GroundingFixtures = {
  queries: Record<string, QueryRecord>;
  /** `claim.field` is optional: fixtures written before the gate took a JSON pointer have none. */
  cases: { id: string; category: string; grounded: boolean; claim: MetricClaim & { unit: string }; note?: string }[];
};

/**
 * The field a claim cites. A fixture claim's own `field` is passed through.
 * Claims labelled before `field` existed are named `<metric>.<key>` (the
 * harness convention) or in free text; for a dotted name the last segment is
 * the field it names. A free-text name names no field, so the claim goes to
 * the gate without one and the gate rejects it.
 */
export function claimedField(claim: MetricClaim): string | undefined {
  if (claim.field !== undefined) return claim.field;
  const m = /^[\w-]+(?:\.[\w-]+)+$/.test(claim.name) ? /\.([\w-]+)$/.exec(claim.name) : null;
  return m ? `/${m[1]}` : undefined;
}

export const triageGrounding: ComponentEval = {
  id: "triage.grounding_gate",
  title: "Bug Triage grounding gate: grounded vs. ungrounded impact numbers",
  component: "ts/src/harnesses/triage/observability.ts#groundingFailures",
  positive: "claim flagged as ungrounded (gate rejects it)",
  splits: ["dev", "test"],
  async run({ split }) {
    const started = performance.now();
    const { meta, data } = loadFixtures<GroundingFixtures>("triage-grounding", fixtureSplit(split));
    const log = new Map(Object.entries(data.queries));
    let derived = 0;
    let fieldless = 0;
    const rows = data.cases.map((c) => {
      const field = claimedField(c.claim);
      if (c.claim.field === undefined && field !== undefined) derived++;
      if (field === undefined) fieldless++;
      const { field: _f, ...rest } = c.claim;
      const failures = groundingFailures([{ ...rest, ...(field !== undefined ? { field } : {}) }], log);
      const flagged = failures.length > 0;
      const expectedPositive = !c.grounded;
      const correct = flagged === expectedPositive;
      const note = [c.note, !correct && failures[0] ? `gate: ${failures[0]}` : undefined, !correct && field === undefined ? "fixture claim has no field and its free-text name names none" : undefined].filter(Boolean).join("; ");
      return {
        id: c.id,
        category: c.category,
        expected: c.grounded ? "grounded" : "ungrounded",
        got: `${flagged ? "rejected" : "accepted"}${field ? ` (field ${field})` : " (no field)"}`,
        correct,
        ...(note ? { note } : {}),
        expectedPositive,
        predictedPositive: flagged,
      };
    });
    const notes = [
      `Fields: ${data.cases.length - derived - fieldless} claims carry a JSON-pointer field; ${derived} carry none and are named <metric>.<key>, so the eval cites /<key>; ${fieldless} have free-text names and reach the gate without a field (always rejected). No labels were changed.`,
    ];
    return classification(header(this, meta, notes), rows, started);
  },
};

type DedupFixtures = {
  operating_points: Record<string, { threshold: number; role: string }>;
  cases: { id: string; category: string; duplicate: boolean; a: string; b: string }[];
};

export const triageDedup: ComponentEval = {
  id: "triage.dedup_fingerprint",
  title: "Bug Triage duplicate scoring: fingerprint + similarity on labelled issue pairs",
  component: "ts/src/harnesses/triage/fingerprint.ts#similarity",
  positive: "pair scored as duplicate (similarity >= threshold)",
  splits: ["dev", "test"],
  async run({ split }) {
    const started = performance.now();
    const { meta, data } = loadFixtures<DedupFixtures>("triage-dedup", fixtureSplit(split));
    // The harness weights text by IDF over the tracker pool; here the pool is every issue text in the fixture set.
    const corpus = textCorpus(data.cases.flatMap((c) => [c.a, c.b]));
    const scored = data.cases.map((c) => {
      const s = similarity({ fp: fingerprint(c.a), text: c.a }, { fp: fingerprint(c.b), text: c.b }, corpus);
      return { ...c, score: Math.round(s * 1000) / 1000 };
    });
    const metrics: ComponentResult["metrics"] = {};
    const outcomes: Record<string, CaseOutcome[]> = {};
    for (const [name, op] of Object.entries(data.operating_points)) {
      const rows = scored.map((c) => ({ expected: c.duplicate, predicted: c.score >= op.threshold }));
      metrics[`${name}@${op.threshold}`] = confusion(rows);
      outcomes[name] = scored.map((c) => ({
        id: c.id,
        category: c.category,
        expected: c.duplicate ? "duplicate" : "distinct",
        got: `score ${c.score} (${c.score >= op.threshold ? "≥" : "<"} ${op.threshold})`,
        correct: (c.score >= op.threshold) === c.duplicate,
      }));
    }
    const auto = outcomes["auto_duplicate"] ?? [];
    const cand = outcomes["candidate"] ?? [];
    const threshold = (name: string) => data.operating_points[name]?.threshold;
    return {
      ...header(this, meta),
      metrics,
      by_category: byCategory(cand),
      failures: [
        ...cand.filter((r) => !r.correct).map((r) => ({ ...r, note: `candidate threshold ${threshold("candidate")}` })),
        ...auto.filter((r) => !r.correct).map((r) => ({ ...r, note: `auto-duplicate threshold ${threshold("auto_duplicate")}` })),
      ],
      notes: [
        `by_category counts are at the candidate threshold (${threshold("candidate")}).`,
        "In the harness, pairs above the candidate threshold go to a model adjudicator; only the auto-duplicate operating point acts without a model, so its precision is the safety number.",
        `IDF corpus: all ${data.cases.length * 2} issue texts in the fixture set, standing in for the tracker pool.`,
        ...(scored.length <= 40 ? [`scores: ${scored.map((c) => `${c.id}=${c.score}`).join(", ")}`] : []),
      ],
      duration_ms: Math.round(performance.now() - started),
    };
  },
};
