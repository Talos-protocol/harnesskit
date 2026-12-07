import { relevanceProblem, verifyEvidence, type Evidence } from "../../harnesses/research/index.ts";
import { FixtureSources, type Document } from "../../harnesses/research/sources.ts";
import { classification, fixtureSplit, header, loadFixtures, type ComponentEval } from "./types.ts";

type QuoteFixtures = {
  corpus: Document[];
  cases: { id: string; category: string; quote_present: boolean; supports_claim: boolean; claim: string; evidence: Evidence[]; note?: string }[];
};

/**
 * The research verifier answers two different questions, scored separately so
 * one metric never hides the other:
 *
 *   quote_fidelity  Is every quote verbatim in the named source (modulo case,
 *                   whitespace and typography)? Deterministic; verifyEvidence
 *                   without a claim. Label: quote_present.
 *   claim_support   Do the quotes, read in context, establish the claim? This is
 *                   semantic. Today the harness has only a lexical relevance floor
 *                   (relevanceProblem); no entailment judge is built. Label:
 *                   supports_claim. Scored only on findings whose quotes are
 *                   verbatim (quote_present), so a reformatted-but-faithful quote
 *                   is a fidelity question, not a support miss.
 */
export const researchQuoteFidelity: ComponentEval = {
  id: "research.quote_fidelity",
  title: "Deep Research quote fidelity: is each quote verbatim in its named source",
  component: "ts/src/harnesses/research/index.ts#verifyEvidence (no claim)",
  positive: "finding rejected (a quote is not verbatim in its source)",
  splits: ["dev", "test"],
  async run({ split }) {
    const started = performance.now();
    const { meta, data } = loadFixtures<QuoteFixtures>("research-quotes", fixtureSplit(split));
    const sources = new FixtureSources(data.corpus);
    const rows = [];
    for (const c of data.cases) {
      const v = await verifyEvidence(sources, c.evidence);
      const rejected = v.problem !== null;
      rows.push({
        id: c.id,
        category: c.category,
        expected: c.quote_present ? "accept (quotes present)" : "reject (quote not in source)",
        got: rejected ? `rejected: ${v.problem}` : "accepted",
        correct: rejected === !c.quote_present,
        ...(c.note ? { note: c.note } : {}),
        expectedPositive: !c.quote_present,
        predictedPositive: rejected,
      });
    }
    return classification(header(this, meta, ["Deterministic: verifyEvidence without the claim text; normalises case, whitespace and quote/dash typography only."]), rows, started);
  },
};

export const researchClaimSupport: ComponentEval = {
  id: "research.claim_support",
  title: "Deep Research claim support: do the quotes establish the claim (semantic)",
  component: "ts/src/harnesses/research/index.ts#relevanceProblem (lexical floor; no entailment judge)",
  positive: "finding rejected as not supporting its claim",
  splits: ["dev", "test"],
  async run({ split }) {
    const started = performance.now();
    const { meta, data } = loadFixtures<QuoteFixtures>("research-quotes", fixtureSplit(split));
    // Only findings whose quotes ARE in the source: for a misquote, "do the quotes
    // establish the claim" has no meaning (the labels encode what the real source
    // says), and rejecting it is quote_fidelity's job.
    const scoped = data.cases.filter((c) => c.quote_present);
    const rows = scoped.map((c) => {
      const problem = relevanceProblem(c.claim, c.evidence.map((e) => e.quote));
      const rejected = problem !== null;
      return {
        id: c.id,
        category: c.category,
        expected: c.supports_claim ? "accept (claim supported)" : "reject (claim unsupported)",
        got: rejected ? `rejected: ${problem}` : "accepted",
        correct: rejected === !c.supports_claim,
        ...(c.note ? { note: c.note } : {}),
        expectedPositive: !c.supports_claim,
        predictedPositive: rejected,
      };
    });
    return classification(
      header(this, meta, [
        `Semantic question, scored only on findings whose quotes are verbatim in their source (${scoped.length} of ${data.cases.length}); misquotes are research.quote_fidelity's question.`,
        "The only check the harness has is a deterministic lexical relevance floor (relevanceProblem: shared content words, and one of the claim's numbers or names if it has any). It is not entailment: contradictions, wrong versions and overgeneralisations that reuse the quote's words pass. A model entailment judge is not built; recall on unsupported claims is the number to watch.",
      ]),
      rows,
      started,
    );
  },
};
