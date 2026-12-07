/**
 * The HarnessKit kernel (design doc 15): the harness as a product. Recipes
 * import from here and nowhere else in the harness layer.
 *
 *   defineHarness(spec)              phases, tools, guards, gates, budgets, case file, profile
 *   HarnessSession.open(h, opts)     one durable run over one workspace (service-ready)
 *   runEmbedded(session, roles)      our model loop drives the session
 *
 * The shared building blocks recipes need (guard helpers, the git-diff
 * backstop, the case file, PhaseFailed, profiles, scripted test adapters)
 * are re-exported from harnesses/common.ts, where the pre-kernel harnesses
 * still import them.
 */
export { defineHarness, DONE, type AgentPhase, type Budgets, type CodePhase, type DomainEvent, type Driver, type Gate, type GateResult, type Guard, type GuardDecision, type Harness, type HarnessSpec, type IntegrityCheck, type Next, type Phase, type RunOutcome, type SessionContext, type SubmitSpec, type ToolCallRecord } from "./harness.ts";
export {
  HarnessSession,
  RequestConflict,
  type Attempt,
  type GateRecord,
  type OpenOptions,
  type PhaseView,
  type SessionOutcome,
  type SessionState,
  type SessionStatus,
  type SubmitResult,
  type ToolResult,
  type VerifyReport,
} from "./session.ts";
export { runEmbedded, type EmbeddedOptions, type ModelRole } from "./drivers/embedded.ts";
export { validatePayload, type JsonSchema } from "./schema.ts";
export {
  analyzeShell,
  bypassReason,
  CaseFile,
  checkProtectedUnchanged,
  isGitInternal,
  pathTarget,
  PhaseFailed,
  PhaseScriptAdapter,
  protectedHit,
  restoreProtected,
  sandboxRoots,
  shellArg,
  shellProtectedWrite,
  snapshotWorkspace,
  turn,
  workspacePath,
  writeHits,
  type GuardOptions,
  type Mode,
  type Models,
  type Profile,
  type ProtectedChange,
  type ProtectedCheck,
  type ShellAnalysis,
  type ShellWrite,
} from "../harnesses/common.ts";
