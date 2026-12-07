import { fingerprint, similarity, textCorpus } from "../../harnesses/triage/fingerprint.ts";
import { groundingFailures, type QueryRecord } from "../../harnesses/triage/observability.ts";
import { confusion } from "../stats.ts";
import { byCategory, classification, loadFixtures, type CaseOutcome, type ComponentEval, type ComponentResult } from "./types.ts";

type GroundingFixtures = {
  queries: Record<string, QueryRecord>;
  cases: { id: string; category: string; grounded: boolean; claim: { name: string; value: number; unit: string; query_id: string }; note?: string }[];
};

export const triageGrounding: ComponentEval = {
  id: "triage.grounding_gate",
  title: "Bug Triage grounding gate: grounded vs. ungrounded impact numbers",
  component: "ts/src/harnesses/triage/observability.ts#groundingFailures",
  positive: "claim flagged as ungrounded (gate rejects it)",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<GroundingFixtures>("triage-grounding");
    const log = new Map(Object.entries(data.queries));
    const rows = data.cases.map((c) => {
      const failures = groundingFailures([c.claim], log);
      const flagged = failures.length > 0;
      const expectedPositive = !c.grounded;
      return {
        id: c.id,
        category: c.category,
        expected: c.grounded ? "grounded" : "ungrounded",
        got: flagged ? "rejected" : "accepted",
        correct: flagged === expectedPositive,
        ...(c.note ? { note: c.note } : {}),
        expectedPositive,
        predictedPositive: flagged,
      };
    });
    return classification({ id: this.id, title: this.title, component: this.component, fixtures: path, positive: this.positive, notes: [] }, rows, started);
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
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<DedupFixtures>("triage-dedup");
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
      id: this.id,
      title: this.title,
      component: this.component,
      fixtures: path,
      positive: this.positive,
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
        `scores: ${scored.map((c) => `${c.id}=${c.score}`).join(", ")}`,
      ],
      duration_ms: Math.round(performance.now() - started),
    };
  },
};
