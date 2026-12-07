/**
 * HarnessKit eval runner — programmatic API (design doc 06).
 *
 *   listSuites()            suites on disk with versions and split counts
 *   runSuite(opts)          L3 suite run (live model or sanity oracle/null)
 *   runComponentEvals()     L2 component evals (deterministic)
 *   renderReport(result)    human-readable report for any result / latest.json
 *   exportLatest()          write evals/results/latest.json
 */
export { listSuites, loadSuite, type SuiteListing } from "./suites.ts";
export { runSuite, UsageError, type RunOptions, type SuiteRun, type Summary, type TaskResult, type TrialResult } from "./runner.ts";
export { COMPONENT_EVALS, runComponentEvals, type ComponentResult, type ComponentsRun } from "./components/index.ts";
export { renderReport } from "./report.ts";
export { exportLatest, type Latest } from "./export.ts";
