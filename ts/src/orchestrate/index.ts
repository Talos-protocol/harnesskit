/**
 * orchestrate: plan DAGs shared by every harness (design doc 16 §3.7).
 *
 * validatePlan → executePlan (durable, critical-path scheduled, replanning)
 * → renderPlan / planToJson / planToMermaid.
 */
export { PROBLEM_CODES } from "./types.ts";
export type {
  NodeBudget,
  NodeKind,
  NodeRole,
  NodeState,
  NodeStatus,
  Plan,
  PlanEvent,
  PlanFailedCode,
  PlanNode,
  PlanProblem,
  PlanResult,
  PlanState,
  ProblemCode,
  StepCatalog,
  StepSpec,
  UnitResult,
} from "./types.ts";
export { validatePlan } from "./validate.ts";
export type { ValidateOptions } from "./validate.ts";
export { globMatch, globsOverlap } from "./globs.ts";
export { PlanFailed, executePlan } from "./execute.ts";
export type { ExecuteOptions, FailedNode, FallbackArgs, NodeRunResult, ReplanArgs, ReplanPatch, RunNode, Selector, UnitInfo } from "./execute.ts";
