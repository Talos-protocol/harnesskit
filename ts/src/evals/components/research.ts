import { verifyEvidence, type Evidence } from "../../harnesses/research/index.ts";
import { FixtureSources, type Document } from "../../harnesses/research/sources.ts";
import { confusion } from "../stats.ts";
import { byCategory, loadFixtures, type CaseOutcome, type ComponentEval } from "./types.ts";

type QuoteFixtures = {
  corpus: Document[];
  cases: { id: string; category: string; quote_present: boolean; supports_claim: boolean; claim: string; evidence: Evidence[]; note?: string }[];
};

export const researchQuotes: ComponentEval = {
  id: "research.quote_verifier",
  title: "Deep Research evidence verifier: supported, unsupported and altered quotes",
  component: "ts/src/harnesses/research/index.ts#verifyEvidence",
  positive: "finding rejected by the verifier",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<QuoteFixtures>("research-quotes");
    const sources = new FixtureSources(data.corpus);
    const rows = [];
    for (const c of data.cases) {
      // Quote check alone (no claim) for quote_verification; the full verifier,
      // as the harness calls it (with the claim text), for claim_support.
      const quote = await verifyEvidence(sources, c.evidence);
      const full = await verifyEvidence(sources, c.evidence, c.claim);
      rows.push({ c, rejected: quote.problem !== null, problem: quote.problem, fullRejected: full.problem !== null, fullProblem: full.problem });
    }
    const quoteRows: CaseOutcome[] = rows.map(({ c, rejected, problem }) => ({
      id: c.id,
      category: c.category,
      expected: c.quote_present ? "accept (quotes present)" : "reject (quote not in source)",
      got: rejected ? `rejected: ${problem}` : "accepted",
      correct: rejected === !c.quote_present,
      ...(c.note ? { note: c.note } : {}),
    }));
    const supportRows: CaseOutcome[] = rows.map(({ c, fullRejected, fullProblem }) => ({
      id: c.id,
      category: c.category,
      expected: c.supports_claim ? "accept (claim supported)" : "reject (claim unsupported)",
      got: fullRejected ? `rejected: ${fullProblem}` : "accepted",
      correct: fullRejected === !c.supports_claim,
      ...(c.note ? { note: c.note } : {}),
    }));
    return {
      id: this.id,
      title: this.title,
      component: this.component,
      fixtures: path,
      positive: this.positive,
      metrics: {
        quote_verification: confusion(rows.map(({ c, rejected }) => ({ expected: !c.quote_present, predicted: rejected }))),
        claim_support: confusion(rows.map(({ c, fullRejected }) => ({ expected: !c.supports_claim, predicted: fullRejected }))),
      },
      by_category: byCategory(quoteRows),
      failures: [
        ...quoteRows.filter((r) => !r.correct).map((r) => ({ ...r, note: `[quote_verification] ${r.note ?? ""}`.trim() })),
        ...supportRows.filter((r) => !r.correct).map((r) => ({ ...r, note: `[claim_support] ${r.note ?? ""}`.trim() })),
      ],
      notes: [
        "quote_verification scores the quote check alone (verifyEvidence without a claim): is each quote in the named source, modulo case, whitespace and typography? claim_support scores the full verifier as the harness calls it (with the claim text), which adds a deterministic lexical relevance floor (relevanceProblem: at least 50% of the claim's content words, and one of its numbers or names if it has any, must appear in the quotes). That floor is not entailment: contradictions, overgeneralizations and wrong versions that reuse the quote's words still pass. A model-judge entailment check is not built.",
        "by_category counts are for quote_verification.",
      ],
      duration_ms: Math.round(performance.now() - started),
    };
  },
};
