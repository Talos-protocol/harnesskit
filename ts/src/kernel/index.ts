/**
 * The HarnessKit kernel (design doc 15): the harness as a product. Recipes
 * import from here and nowhere else in the harness layer.
 *
 *   defineHarness(spec)              phases, tools, guards, gates, budgets, case file, profile
 *   HarnessSession.open(h, opts)     one durable run over one workspace (service-ready)
 *   runEmbedded(session, roles)      our model loop drives the session
 *
 * Platform packages plug in through optional spec fields (`skills`, `memory`,
 * `context`, `tools`): the session loads the skill pack, opens memory on its
 * durable context and records both in `run.started`; the embedded driver
 * routes tools, offloads large outputs and compiles every model call.
 *
 * The kernel library (kernel/library/) holds the building blocks recipes
 * share: reusable guards (`guards.*`) and phases (`phases.*`), the
 * git-diff backstop, path globs, the case file, PhaseFailed, profiles and
 * the scripted test adapter. Shared gates live in the verify package
 * (`../verify/index.ts`).
 */
export {
  defineHarness,
  DONE,
  type AgentPhase,
  type Budgets,
  type CheckPolicy,
  type CodePhase,
  type ContextSpec,
  type DomainEvent,
  type Driver,
  type Escalation,
  type Gate,
  type GateResult,
  type Guard,
  type GuardDecision,
  type Harness,
  type HarnessSpec,
  type IntegrityCheck,
  type MemorySpec,
  type Next,
  type Phase,
  type RunOutcome,
  type SessionContext,
  type SkillsSpec,
  type SubmitSpec,
  type Support,
  type ToolCallRecord,
  type ToolsSpec,
} from "./harness.ts";
export { ALWAYS_LOADED, DEFAULT_CONTEXT, DEFAULT_SKILLS_ROOT, fencedRecall } from "./integration.ts";
export {
  HarnessSession,
  RequestConflict,
  type Attempt,
  type GateRecord,
  type Integration,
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
export * from "./library/index.ts";
