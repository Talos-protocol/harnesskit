/**
 * verify (doc 16 §3.8): the shared gates, as kernel `Gate` values with stable
 * dotted ids, and the pure checks behind them.
 *
 *   gates.testsPass({ cmd })                 tests.pass
 *   gates.reproRed({ command, signature })   repro.red
 *   gates.diffScoped(globs, { deny })        diff.scoped
 *   gates.protectedUnchanged(globs, { base })protected.unchanged
 *   gates.pathsExist({ paths })              paths.exist
 *   gates.treeUnchanged({ base })            tree.unchanged
 *   gates.groundedNumbers({ metrics, log })  grounding.numbers
 *   gates.quoteCheck({ sources, findings })  research.quotes
 *   gates.citationsResolve({ report, claims })research.citations
 *   gates.numbersCited({ report, claims })   grounding.numbers (reports)
 *
 * Recipes pass `id` to record a gate under the id their skills list (e.g.
 * `citations`). `PENDING_GATES` names the skill gate ids no recipe records
 * yet, each with its reason.
 *
 * `tap(gate, fn)` observes a gate's result; `checkSoft(s, gate, payload)`
 * runs a gate whose failure is a finding rather than a retry.
 *
 * Doc 22: `classifyFailure` says what a failing test run is evidence of (the code, a broken test,
 * or nothing: it could not run); the engine checks resolve a typed location to the file it means,
 * map traceback frames and diff hunks to code units, and test whether the tests reach the change.
 */
export { checkSoft, citedPath, GATE_IDS, gates, tap, type CitationsResolveOptions, type PathsExistOptions, type TreeUnchangedOptions, type DiffScopedOptions, type GroundedNumbersOptions, type NumbersCitedOptions, type ProtectedUnchangedOptions, type QuoteCheckOptions, type ReproRedOptions, type TestsPassOptions } from "./gates.ts";
export { citationProblems, numberProblems } from "./citations.ts";
export { faithfulTo, groundingFailures, numericPointers, resolvePointer, type MetricClaim, type QueryRecord } from "./grounding.ts";
export { PENDING_GATES } from "./pending.ts";
export { contentTerms, normalizeForMatch, relevanceProblem, RELEVANCE_MIN_SHARED_TERMS, verifyEvidence, type DocumentSource, type Evidence, type SourceDocument, type VerifiedSource } from "./quotes.ts";
export { changedFiles, scopeViolations, type ScopeText } from "./scope.ts";
export { classifyFailure, defaultIsTest, describeFailure, failedTests, parseFrames, type ClassifyOptions, type ExecLike, type FailureClass, type FailureReport, type Frame } from "./failures.ts";
export { changedUnits, diffRanges, resolveLocation, testReach, unitsAtFrames, type Reach, type Resolution, type ResolveResult } from "./engine-checks.ts";
