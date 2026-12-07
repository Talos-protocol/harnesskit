/**
 * Plan DAG types (design doc 16 §3.7).
 *
 * A plan is data: nodes name a catalog step and bind each of the step's inputs
 * to another node's output (`"<nodeId>.<output>"`), a plan input
 * (`"$input.<name>"`) or, inside a map node, the current item (`"$item"`).
 * Edges are implied by those bindings, so a plan cannot say one thing in its
 * edges and another in its inputs.
 */

export type NodeKind = "task" | "map" | "fanout_select" | "join";
export type NodeRole = "main" | "worker" | "reviewer";

export type NodeBudget = {
  /** Passed through to `runNode`; the runner enforces it. */
  maxSteps?: number;
  /** Per unit (one task run, one map item, one candidate). Exceeding it fails the unit. */
  maxCostUsd?: number;
  /** Per unit wall-clock deadline; the unit's AbortSignal fires when it passes. */
  deadlineMs?: number;
};

export type PlanNode = {
  id: string;
  kind: NodeKind;
  /** Catalog step id. */
  step: string;
  /** Step input name → `"<nodeId>.<output>"` | `"$input.<name>"` | `"$item"` (map only). */
  inputs: Record<string, string>;
  /** Path globs this node may write. Concurrent nodes must own disjoint paths. */
  owns?: string[];
  role?: NodeRole;
  budget?: NodeBudget;
  /** fanout_select: number of candidates (≥ 2). */
  k?: number;
  /** map: `"<nodeId>.<listOutput>"` to iterate over. */
  over?: string;
  /** Short human label for renderers; defaults to the id. */
  label?: string;
};

export type Plan = {
  id: string;
  goal: string;
  nodes: PlanNode[];
  /** Declared plan inputs. When present, every `$input.<name>` must be one of them. */
  inputs?: string[];
  /** Declared output nodes. Without it a plan must have exactly one terminal (sink). */
  terminals?: string[];
  /** Whole-plan limits, checked against node budgets and catalog estimates. */
  budget?: { maxCostUsd?: number; deadlineMs?: number };
};

export type StepSpec = {
  inputs: string[];
  outputs: string[];
  description: string;
  /** Outputs that are lists, and so may feed `map.over`. */
  listOutputs?: string[];
  /** Expected duration; drives critical-path scheduling and estimates in renders. */
  estimateMs?: number;
  estimateCostUsd?: number;
};

export type StepCatalog = Record<string, StepSpec>;

export const PROBLEM_CODES = [
  "malformed_plan",
  "malformed_node",
  "invalid_id",
  "duplicate_id",
  "unknown_kind",
  "unknown_step",
  "bad_reference",
  "missing_node",
  "undeclared_output",
  "unbound_input",
  "unknown_input",
  "unknown_plan_input",
  "item_outside_map",
  "cycle",
  "unreachable",
  "dangling",
  "no_terminal",
  "multiple_terminals",
  "terminal_has_consumers",
  "map_without_over",
  "map_over_not_list",
  "over_without_map",
  "fanout_k",
  "k_without_fanout",
  "join_arity",
  "invalid_owns",
  "ownership_overlap",
  "budget_invalid",
  "budget_exceeds_plan",
  "deadline_exceeds_plan",
  "deadline_below_estimate",
  "deadline_infeasible",
] as const;

export type ProblemCode = (typeof PROBLEM_CODES)[number];

export type PlanProblem = {
  /** Stable machine-readable code. */
  code: ProblemCode;
  /** The node the problem is about; absent for whole-plan problems. */
  nodeId?: string;
  /** One sentence a planner (human or model) can act on. */
  message: string;
  /** Other nodes involved (overlap partner, other terminals, cycle members). */
  related?: string[];
  /** For `cycle`: the closed path in data-flow order, e.g. `["a", "b", "a"]`. */
  path?: string[];
};

// ── Execution state ────────────────────────────────────────────────────────

export type NodeStatus = "pending" | "running" | "done" | "failed" | "skipped" | "replanned";

/** One run of `runNode` (a task, one map item, one candidate) or of the selector. */
export type UnitResult = {
  ok: boolean;
  outputs?: Record<string, unknown>;
  error?: string;
  costUsd?: number;
  durationMs?: number;
  startedAtMs?: number;
};

export type NodeState = {
  status: NodeStatus;
  outputs?: Record<string, unknown>;
  error?: string;
  costUsd: number;
  durationMs?: number;
  startedAtMs?: number;
  /** map: one entry per item, in item order (null until the item finishes). */
  items?: (UnitResult | null)[];
  /** fanout_select: one entry per candidate (null until it finishes). */
  candidates?: (UnitResult | null)[];
  selected?: number;
  selectReason?: string;
  /** 0 for the original plan; n for nodes introduced by the n-th accepted replan. */
  generation: number;
};

export type PlanState = {
  planId: string;
  /** Node id → state, in plan order. Nodes removed by a replan stay, marked `replanned`. */
  nodes: Record<string, NodeState>;
  /** Accepted replans. */
  replans: number;
  /** Replan attempts that were invalid, threw, or whose new nodes failed. */
  badReplans: number;
  costUsd: number;
};

export type PlanResult = {
  status: "succeeded" | "fallback";
  /** The plan that finished (after any replans). */
  plan: Plan;
  state: PlanState;
  /** Terminal node id → its outputs. Empty for a fallback. */
  outputs: Record<string, Record<string, unknown>>;
  /** The single terminal's outputs, or the fallback's result. */
  output: unknown;
};

export type PlanEvent =
  | { type: "plan.started"; planId: string; nodes: string[]; replayed: boolean }
  | { type: "node.started"; nodeId: string; units: number; replayed: boolean }
  | { type: "unit.completed"; nodeId: string; unit: string; ok: boolean; error?: string; replayed: boolean }
  | { type: "node.completed"; nodeId: string; durationMs?: number; costUsd: number; replayed: boolean }
  | { type: "node.failed"; nodeId: string; error: string; replayed: boolean }
  | { type: "node.selected"; nodeId: string; index: number; reason?: string; replayed: boolean }
  | { type: "node.skipped"; nodeId: string; replayed: boolean }
  | { type: "replan.started"; attempt: number; failed: string[]; replayed: boolean }
  | { type: "replan.rejected"; attempt: number; problems: PlanProblem[]; error?: string; replayed: boolean }
  | { type: "replan.applied"; attempt: number; added: string[]; removed: string[]; replayed: boolean }
  | { type: "fallback.started"; reason: string; replayed: boolean }
  | { type: "plan.completed"; status: PlanResult["status"]; replayed: boolean }
  | { type: "plan.failed"; code: PlanFailedCode; message: string; replayed: boolean };

export type PlanFailedCode = "invalid_plan" | "node_failed" | "replan_exhausted" | "fallback_failed" | "budget_exceeded" | "stalled";
