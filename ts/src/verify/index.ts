/**
 * verify (doc 16 §3.8): the shared gates, as kernel `Gate` values with stable
 * dotted ids, and the pure checks behind them.
 *
 *   gates.testsPass({ cmd })                 tests.pass
 *   gates.reproRed({ command, signature })   repro.red
 *   gates.diffScoped(globs, { deny })        diff.scoped
 *   gates.protectedUnchanged(globs, { base })protected.unchanged
 *   gates.groundedNumbers({ metrics, log })  grounding.numbers
 *   gates.quoteCheck({ sources, findings })  research.quotes
 *   gates.citationsResolve({ report, claims })research.citations
 *
 * `tap(gate, fn)` observes a gate's result; `checkSoft(s, gate, payload)`
 * runs a gate whose failure is a finding rather than a retry.
 */
export { checkSoft, GATE_IDS, gates, tap, type CitationsResolveOptions, type DiffScopedOptions, type GroundedNumbersOptions, type ProtectedUnchangedOptions, type QuoteCheckOptions, type ReproRedOptions, type TestsPassOptions } from "./gates.ts";
export { citationProblems } from "./citations.ts";
export { faithfulTo, groundingFailures, numericPointers, resolvePointer, type MetricClaim, type QueryRecord } from "./grounding.ts";
export { contentTerms, normalizeForMatch, relevanceProblem, RELEVANCE_MIN_SHARED_TERMS, verifyEvidence, type DocumentSource, type Evidence, type SourceDocument, type VerifiedSource } from "./quotes.ts";
export { changedFiles, scopeViolations, type ScopeText } from "./scope.ts";
