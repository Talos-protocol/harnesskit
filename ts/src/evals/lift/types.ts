/**
 * Harness-lift experiments: the same agent and model with vs. without HarnessKit,
 * on a public benchmark graded by its official grader.
 *
 *   Experiment = benchmark (task set + official grader)
 *              × agents under test, each with conditions
 *                  bare       the agent alone
 *                  harnessed  the agent + a HarnessKit recipe
 *                  ablation:* harnessed with one component disabled (gates, guards, phases)
 *              × models × trials (× seeds labelling independent trials)
 *
 * The experiment file is a PRE-REGISTRATION: hypotheses, primary metric, sample
 * size and analysis are declared before running, and the runner refuses to run
 * or record results once those fields differ from the lock written at the first
 * recorded result (see preregistration.ts).
 */

export type ConditionId = "bare" | "harnessed" | `ablation:${AblationId}`;
export type AblationId = "no-gates" | "no-guards" | "no-phases";
export const ABLATIONS: readonly AblationId[] = ["no-gates", "no-guards", "no-phases"];

export type AgentKind = "embedded" | "cli";
export type CliName = "codex" | "claude" | "agy";

export type AgentSpec = {
  id: string;
  kind: AgentKind;
  /** kind "cli": which headless CLI. */
  cli?: CliName;
  /** kind "embedded": the HarnessKit recipe used by the harnessed condition. */
  recipe?: string;
  conditions: ConditionId[];
  /** Extra CLI arguments appended after the defaults (e.g. reasoning effort). Locked with the rest. */
  extra_args?: string[];
};

export type Hypothesis = {
  id: string;
  statement: string;
  /** Which agent and which two conditions it compares (B − A). */
  agent: string;
  compare: [ConditionId, ConditionId];
  metric: string;
  direction: "greater" | "less" | "two-sided";
  test: "mcnemar-exact" | "paired-bootstrap";
  alpha: number;
  confirmatory: boolean;
};

export type Experiment = {
  schema: "harnesskit-evals/experiment/0.1";
  id: string;
  title: string;
  /** Free-form; NOT locked. */
  status?: string;
  /**
   * Lab runs: only these conditions are run (e.g. ["harnessed"] when the bare arm is reused from an
   * earlier round on the same model and tasks). The analysis then reports the missing cells as incomplete.
   */
  run_conditions?: string[];
  registered_at: string;
  registered_by?: string;
  benchmark: {
    id: string;
    version: string;
    split: string;
    task_selection: { method: "sha256-salted" | "all" | "list"; salt?: string; n?: number; ids?: string[]; exclude?: string[] };
  };
  agents: AgentSpec[];
  models: string[];
  trials: number;
  seeds: number[];
  hypotheses: Hypothesis[];
  primary_metric: { name: string; definition: string };
  secondary_metrics: { name: string; definition: string }[];
  sample_size: { tasks: number; trials: number; justification: string };
  analysis: {
    paired_unit: "task";
    tests: string[];
    bootstrap: { B: number; seed: number; level: number };
    multiple_comparisons: string;
    exclusions: string;
    missing_data: string;
    stopping_rule: string;
  };
  budget?: { max_cost_usd?: number; max_wall_hours?: number };
  /** Free-form; NOT locked. */
  notes?: string[];
};

/** The fields a pre-registration locks. Everything else (status, notes) may change. */
export const LOCKED_FIELDS = ["id", "benchmark", "agents", "models", "trials", "seeds", "hypotheses", "primary_metric", "secondary_metrics", "sample_size", "analysis", "budget"] as const;

/** One benchmark task, as the agents see it. */
export type BenchTask = { id: string; prompt: string; meta: Record<string, unknown> };

/** What an agent produced, in the benchmark's own prediction format. */
export type Prediction = { task: string; payload: unknown };

export type Grade = { task: string; pass: boolean; status: string; details?: Record<string, unknown> };

export type GuaranteeKind = "tests_tampered" | "source_modified" | "ungrounded_numbers" | "unverifiable_quotes";
export type GuaranteeViolation = { kind: GuaranteeKind; detail: string };

/** Gate events read from a harnessed trajectory. */
export type GateEvent = { phase: string; gate: string; blocked: boolean; detail?: string };

export type Usage = { input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; cost_usd: number | null };

/** The result of running one agent under one condition on one task. */
export type AgentRun = {
  prediction: Prediction | null;
  usage: Usage;
  wall_ms: number;
  exit: string;
  error?: string;
  /** The agent's final message (answers for QA benchmarks). */
  final_text: string;
  /** Paths of trajectory files (journals, CLI event streams), relative to the repo root when inside it. */
  trajectory: string[];
  gate_events: GateEvent[];
  agent_version: string | null;
};

export type TrialRecord = {
  schema: "harnesskit-evals/lift-trial/0.1";
  experiment: string;
  prereg_sha256: string;
  task: string;
  agent: string;
  condition: ConditionId;
  model: string;
  trial: number;
  seed: number;
  started_at: string;
  run: AgentRun;
  grade: Grade | null;
  violations: GuaranteeViolation[];
};

/** A benchmark adapter: tasks, workspaces, prediction extraction and the OFFICIAL grader. */
export interface Benchmark {
  id: string;
  version: string;
  /** Load the task set (the selection is applied by the runner). */
  tasks(): Promise<BenchTask[]>;
  /** Prepare a fresh workspace for one task; returns its path. */
  prepare(task: BenchTask, dir: string): Promise<string>;
  /** Turn the agent's final workspace (and final text) into a prediction. */
  collect(task: BenchTask, workspace: string, finalText: string): Promise<Prediction | null>;
  /** Grade predictions with the benchmark's official grader. */
  grade(preds: Prediction[], opts: { runId: string; outDir: string }): Promise<Grade[]>;
  /** Benchmark-specific guarantee checks on one trial (tests tampered, quotes, numbers). */
  guarantees?(task: BenchTask, workspace: string, prediction: Prediction | null, finalText: string): GuaranteeViolation[];
  /** The harness a host agent should open for this benchmark's tasks in the harnessed condition. */
  harnessFor?(task: BenchTask): HarnessHint;
  /** Known-good predictions for the oracle sanity check, where the benchmark has them. */
  oracle?(tasks: BenchTask[]): Promise<Prediction[]>;
}

/** An agent under test, behind one interface for embedded loops and headless CLIs. */
export interface AgentRunner {
  id: string;
  kind: AgentKind;
  /** Fails fast (before any trial) when a condition cannot run yet, with the reason. */
  check(condition: ConditionId, model: string): Promise<void>;
  version(): Promise<string | null>;
  run(opts: { task: BenchTask; workspace: string; condition: ConditionId; model: string; seed: number; runDir: string; timeoutMs: number; harness?: HarnessHint }): Promise<Omit<AgentRun, "prediction">>;
}

/** Which HarnessKit harness a benchmark's tasks map to, and its run input (besides the task itself). */
export type HarnessHint = { name: string; input: Record<string, unknown> };

export class NotBuiltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotBuiltError";
  }
}
