/**
 * Harness-lift experiments (design doc 06 §6, §9): the same agent and model with
 * vs. without HarnessKit on a public benchmark, pre-registered, paired.
 *
 *   loadExperiment(file)        parse + validate a pre-registration
 *   preregHash(e)               sha256 of the locked fields
 *   runExperiment(opts)         run every task × agent × condition × model × trial,
 *                               grade with the official grader, analyse
 *   analyzeExperiment(file)     re-analyse recorded trials
 *   analyze(e, records, n)      the registered analysis (pure)
 *   mcnemarExact, pairedBootstrap, holm   paired statistics
 */
export { analyze, compare, type Analysis, type Comparison, type ConditionSummary, type HypothesisResult } from "./analysis.ts";
export { CliAgent, CLIS } from "./agents/cli.ts";
export { EmbeddedAgent, resolveAdapter } from "./agents/embedded.ts";
export { isTestPath, parseUnifiedDiff, sourceModified, testsTampered, ungroundedNumbers, unverifiableQuotes } from "./guarantees.ts";
export { assertUnchanged, ensureLock, loadExperiment, preregHash, PreregistrationError, validateExperiment } from "./preregistration.ts";
export { analyzeExperiment, experimentStatus, gradePending, runExperiment, selectTasks, type LiftResults } from "./runner.ts";
export { holm, mcnemarExact, mcnemarOneSided, pairBinary, pairedBootstrap, pairNumeric } from "./stats.ts";
export * from "./types.ts";
