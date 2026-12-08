import type { LoopAssist } from "../runtime/loop.ts";
import type { Effect, ToolCallPart } from "../core/types.ts";
import type { ActivityOptions } from "../durable/context.ts";
import type { CaseFile, Profile } from "../harnesses/common.ts";
import type { Memory, MemoryMode } from "../memory/index.ts";
import type { Redactor } from "../runtime/redact.ts";
import type { Tool } from "../runtime/tool.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { Skill } from "../skills/index.ts";
import type { JsonSchema } from "./schema.ts";
import type { Decider, DecisionPoint, DecisionPoints } from "./decisions.ts";

/**
 * The harness definition (design doc 15 §2). A harness is everything around
 * an agent's decisions: phases and their order, the tools and guards of each
 * phase, the submission schema and gates that end it, budgets, setup and
 * teardown, the case file and the integrity checks. The agent that makes the
 * decisions plugs in through a driver (kernel/drivers/); the definition never
 * names one.
 *
 * Type parameters, used throughout the kernel:
 * - `I` the run input (pure data, JSON-serializable: it is stored in the run dir),
 * - `C` the case file (externalized structured state, journaled on every set),
 * - `S` recipe state: plain in-memory values the hooks share. It is never
 *   persisted; it is rebuilt on resume because the kernel re-runs the same
 *   deterministic hooks over the journal (doc 15 §5).
 */

/**
 * Where the run goes next: a phase id, or a phase id with an entry `brief`
 * (the first message of the entry) and a `label` (this entry's name in the
 * journal and the `[phase:…]` tag, for phases entered once per item, e.g.
 * `research.w1.q2`; default the id), or `DONE`.
 */
export type Next = string | { to: string; brief?: string; label?: string };

/** The terminal transition: the run succeeded. */
export const DONE = "done";

export type GuardDecision = { deny?: string };

/**
 * Pre-tool policy. Sees every tool call that goes through the session (the
 * embedded loop's calls and an external agent's `callTool`) before it runs.
 * A guard is a first line of defence with a precise message; it cannot see
 * an external agent's own edit tools. Integrity checks and gates are the
 * guarantee (doc 15 §6).
 */
export type Guard<I = any, C extends Record<string, unknown> = any, S = any> = (call: ToolCallPart, s: SessionContext<I, C, S>) => GuardDecision | Promise<GuardDecision>;

/** A gate's verdict. `evidence` is journaled in the `verify.result` event; `feedback` goes back to the agent. */
export type GateResult = { pass: true; evidence?: Record<string, unknown> } | { pass: false; feedback: string; evidence?: Record<string, unknown> };

/**
 * Verification that must pass before a phase completes. Runs after the
 * submission is schema-valid; gates run in order and the first failure ends
 * the attempt. Side effects (running tests, reading the tree) go through
 * `s.step`, so they are journaled and never repeated on replay.
 */
export type Gate<I = any, C extends Record<string, unknown> = any, S = any, P = any> = {
  id: string;
  check: (s: SessionContext<I, C, S>, payload: P) => Promise<GateResult>;
};

/** The structured output that ends a phase. The schema is the submit tool's input schema (an object). */
export type SubmitSpec<P = any> = {
  name: string;
  description: string;
  schema: { properties: Record<string, JsonSchema>; required?: string[] } & JsonSchema;
  /** Extra semantic validation after the schema check: a problem sentence, or null. */
  validate?: (payload: P) => string | null;
  /**
   * Repair a submission's shape after the generic coercion and before the schema check (both drivers, and the payload gates see).
   * For shapes models send often that are unambiguous for this recipe, e.g. a claim sent as a bare
   * string becomes a claim without evidence, which the gate then judges, instead of a rejection.
   */
  repair?: (payload: unknown, input: any) => unknown;
};

export type Budgets = {
  /** Model steps per attempt (embedded driver). */
  maxSteps: number;
  maxOutputTokens?: number;
  /** Attempts per phase entry: a failed gate starts a new attempt with feedback until this many have failed. Default 1. */
  maxAttempts?: number;
};

/** A phase an agent works in: it ends with a submission that passes its gates. */
export type AgentPhase<I = any, C extends Record<string, unknown> = any, S = any, P = any> = {
  kind?: "agent";
  /** The phase's system prompt. */
  instructions: string | ((s: SessionContext<I, C, S>) => string);
  /** The first message of a phase entry, unless the transition into it supplied one. */
  brief?: (s: SessionContext<I, C, S>) => string;
  /** Which of the driver's models runs the phase (embedded driver). Default `"main"`. */
  role?: string;
  /** Tool factory. Called once per session and phase; tools may share recipe state. */
  tools?: (s: SessionContext<I, C, S>) => Tool[];
  guards?: Guard<I, C, S>[];
  submit: SubmitSpec<P>;
  gates?: Gate<I, C, S, P>[];
  budgets: Budgets | ((profile: Profile, s: SessionContext<I, C, S>) => Budgets);
  /** Failure message when `maxAttempts` attempts failed their gates. */
  exhausted?: (s: SessionContext<I, C, S>) => string;
  /** Record the accepted submission (case file, recipe state). Runs after every gate passed. */
  accept?: (s: SessionContext<I, C, S>, payload: P) => void | Promise<void>;
  /** Choose the next phase. Throw `PhaseFailed` to end the run as failed. */
  next: (s: SessionContext<I, C, S>, payload: P) => Next | Promise<Next>;
};

/** A deterministic workflow step: harness code, no agent. Its side effects go through `s.step`. */
export type CodePhase<I = any, C extends Record<string, unknown> = any, S = any> = {
  kind: "code";
  run: (s: SessionContext<I, C, S>) => Next | Promise<Next>;
};

export type Phase<I = any, C extends Record<string, unknown> = any, S = any> = AgentPhase<I, C, S> | CodePhase<I, C, S>;

/** An on-demand integrity backstop (`session.verify()`), e.g. the protected-files diff. */
export type IntegrityCheck<I = any, C extends Record<string, unknown> = any, S = any> = {
  id: string;
  check: (s: SessionContext<I, C, S>) => Promise<{ ok: boolean; details?: Record<string, unknown> }>;
};

export type RunOutcome = "success" | "failed" | "abandoned";

/**
 * Platform packages a harness opts into (doc 16 §4). Every field is optional;
 * a harness that sets none of `skills`, `memory`, `context` and `tools` runs
 * exactly as before (same requests, same journal). Setting any of them turns
 * on the integrated embedded path: the phase's tools go through a ToolRouter
 * (with `memory_*` and `artifact_read`), large outputs are offloaded to the
 * blob store, and every model call is compiled by the ContextEngine.
 */
export type SkillsSpec = {
  /** The skill pack section (`skills/<harness>/`) that drives this harness; `shared/` skills are added. */
  harness: string;
  /** Pack root. Default: `OpenOptions.skillsRoot`, else the HarnessKit repo's `skills/`. Relative paths resolve against the workspace. */
  root?: string;
};

export type MemorySpec = {
  /** Default `"live"`. `OpenOptions.memoryMode` overrides it (benchmarks pin `"frozen"` or ablate with `"off"`). */
  mode?: MemoryMode;
  /** The run reads attacker-controllable text (issues, web pages): notes it proposes are marked untrusted. */
  untrustedInput?: boolean;
};

export type ContextSpec = {
  /** Token budget per model call; compaction summarises the oldest turns above it. Default 150 000. */
  budgetTokens?: number;
  /** Tool results older than this many assistant turns are stubbed (readable by handle). Default 6. */
  clearAfterTurns?: number;
  /** Tool outputs longer than this many characters are offloaded to the blob store. Default 8000. */
  offloadChars?: number;
  /**
   * Stub old tool results in batches of this many turns instead of one turn at a time, so the
   * message prefix stays byte-identical between batches (provider prompt caches). Default 1.
   */
  clearBatch?: number;
  /** Per-input overrides of the settings above (a recipe strategy with its own context policy). */
  forInput?: (input: any) => Partial<Pick<ContextSpec, "budgetTokens" | "clearAfterTurns" | "offloadChars" | "clearBatch">> | undefined;
  /**
   * The case fields the model sees in its context (default: the whole case file).
   * Leave out what the model doesn't need and what varies between identical runs
   * (raw command output with timings): it would break prompt caching and cassettes.
   */
  caseView?: (data: Record<string, unknown>) => Record<string, unknown>;
};

export type ToolsSpec = {
  /** Defer the phase's tools behind `tool_search` above this many tools or schema tokens. Default: the router's (10 tools, 10 000 tokens). */
  deferAbove?: { tools?: number; schemaTokens?: number };
};

export type HarnessSpec<I, C extends Record<string, unknown>, S> = {
  name: string;
  version: string;
  /** Profile when the caller names none. Default `"standard"`. */
  defaultProfile?: Profile;
  /** Default run id for an input, so re-running the same input resumes it. Default: `<name>-<hash(input, repo)>`. */
  runId?: (input: I, repo: string) => string;
  /** The initial case file. */
  case: (input: I, profile: Profile) => C;
  /** The initial recipe state. */
  state: (input: I) => S;
  /** Extra `run.started` fields (hashes and settings, never secrets). */
  manifest?: (s: SessionContext<I, C, S>) => Record<string, unknown>;
  /** Runs once per run, before the first phase (e.g. bootstrap). Journaled through `s.step` like any hook. */
  setup?: (s: SessionContext<I, C, S>) => void | Promise<void>;
  /** The first phase. */
  start: Next | ((s: SessionContext<I, C, S>) => Next);
  phases: Record<string, Phase<I, C, S>>;
  /** Guards applied in every phase, before the phase's own. */
  guards?: Guard<I, C, S>[];
  integrity?: IntegrityCheck<I, C, S>[];
  /** Runs when the run ends (success, failure or abandonment). Returned fields are added to `run.finished`. */
  teardown?: (s: SessionContext<I, C, S>, end: { outcome: RunOutcome; reason?: string }) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;
  /** Skill pack section for this harness: phase skills and the skill index enter the context; `s.skills` and `status().skills` name them. */
  skills?: SkillsSpec;
  /** Project and procedural memory: journaled reads (`s.memory`), `memory_search` / `memory_note` tools, playbook bullets in the context. */
  memory?: MemorySpec;
  /** ContextEngine settings for the embedded driver. */
  context?: ContextSpec;
  /** ToolRouter settings for the embedded driver. */
  tools?: ToolsSpec;
  /**
   * Loop assists for the embedded driver (doom-loop detection, step-budget
   * warnings, a reasoning-effort schedule). A function sees the run's input, so
   * a recipe can turn them on per strategy. The budget warning names the phase's submit tool.
   */
  loop?: LoopAssist | ((input: I) => LoopAssist | undefined);
  /** Append the model family's notes (skills/models/<family>.md) to each phase's instructions in the embedded driver. */
  modelNotes?: boolean | ((input: I) => boolean);
  /**
   * Who answers the run's decision points (kernel/decisions.ts): step nudges, retry-or-accept
   * after a failed gate, fresh attempts. Default: none (the kernel's fixed behaviour).
   */
  decisions?: (input: I) => Decider | undefined;
};

/** A validated harness definition. */
export type Harness<I = any, C extends Record<string, unknown> = any, S = any> = { readonly spec: HarnessSpec<I, C, S> };

export type Driver = "embedded" | "service";

/**
 * What hooks (setup, gates, guards, transitions, code phases, teardown) see.
 * Everything here is replay-safe: reads are deterministic given the journal,
 * and the only ways to touch the world are `step` (a journaled activity) and
 * the case file.
 */
export interface SessionContext<I = any, C extends Record<string, unknown> = any, S = any> {
  readonly harness: string;
  readonly runId: string;
  readonly runDir: string;
  readonly input: I;
  readonly profile: Profile;
  readonly driver: Driver;
  readonly sandbox: Sandbox;
  /** A live resource passed to `HarnessSession.open({ resources })` (not persisted; supplied again on every open). Throws if missing. */
  resource<T>(name: string): T;
  /** Secret redaction for anything that reaches the agent, the journal or the case file. Tool output is already redacted. */
  readonly redact: Redactor;
  /** True when this process resumed a run that already had journal events. */
  readonly resumed: boolean;
  readonly case: CaseFile<C>;
  readonly state: S;
  /** The current phase id (agent or code), or null before the first and after the last. */
  readonly phase: string | null;
  /** The current entry's label (see `Next`); the phase id unless the transition named one. */
  readonly label: string | null;
  /** Attempt number within the current phase entry (1-based). */
  readonly attempt: number;
  /** Tool calls of the current agent-phase entry, with their (redacted, truncated) results, in order. Includes the submission. */
  readonly toolCalls: readonly ToolCallRecord[];
  /**
   * The run's memory, opened on the session's durable context: every read is a
   * journaled activity, so replay sees the recorded result. Mode `"off"` (reads
   * empty, nothing journaled) unless the harness sets `memory`.
   */
  readonly memory: Memory;
  /** The skills that drive the current phase (own, then shared). Empty unless the harness sets `skills`. */
  readonly skills: readonly Skill[];
  /** A journaled side effect: runs once, its result is recorded and replayed. `fn` gets the idempotency key. */
  step<T>(name: string, input: unknown, fn: (key: string) => Promise<T>, opts: { effect: Effect } & Partial<ActivityOptions<T>>): Promise<T>;
  /** Record a gate verdict from a code phase (agent-phase gates are recorded by the kernel). */
  verdict(gate: string, pass: boolean, evidence?: Record<string, unknown>, phase?: string): void;
  /** Journal a domain event (approvals, delegation, memory). Lifecycle events (run, phase, tool, activity, verify, case) belong to the kernel. */
  event(type: DomainEvent, data: Record<string, unknown>): void;
  /** Ask the run's decider (`spec.decisions`) at a decision point, journaled. Undefined: no decider or no answer (use the default). */
  decide<P extends DecisionPoint>(point: P, obs: DecisionPoints[P][0]): Promise<DecisionPoints[P][1] | undefined>;
}

export type ToolCallRecord = { name: string; input: unknown; content: string; is_error: boolean };

/** The journal event types a recipe may write itself through `s.event`. */
export type DomainEvent = "approval.requested" | "approval.resolved" | "agent.delegated" | "agent.returned" | "memory.read" | "memory.write" | "budget.warning" | "error";

/**
 * Define a harness. Checks the phase graph's static parts (start and every
 * phase exist, agent phases have a submit schema) and returns the definition
 * for `HarnessSession.open` and the drivers.
 */
export function defineHarness<I, C extends Record<string, unknown>, S>(spec: HarnessSpec<I, C, S>): Harness<I, C, S> {
  if (!spec.name || !/^[a-z][\w-]*$/.test(spec.name)) throw new Error(`defineHarness: invalid name ${JSON.stringify(spec.name)}`);
  if (!spec.version) throw new Error(`defineHarness(${spec.name}): version is required`);
  const ids = Object.keys(spec.phases);
  if (ids.length === 0) throw new Error(`defineHarness(${spec.name}): no phases`);
  if (ids.includes(DONE)) throw new Error(`defineHarness(${spec.name}): "${DONE}" is reserved`);
  if (typeof spec.start === "string" && spec.start !== DONE && !ids.includes(spec.start)) throw new Error(`defineHarness(${spec.name}): start phase ${spec.start} is not defined`);
  if (spec.skills && !spec.skills.harness) throw new Error(`defineHarness(${spec.name}): skills.harness names the skill pack section`);
  if (spec.memory?.mode !== undefined && !["live", "frozen", "off"].includes(spec.memory.mode)) throw new Error(`defineHarness(${spec.name}): memory.mode must be live, frozen or off`);
  for (const k of ["budgetTokens", "clearAfterTurns", "offloadChars"] as const) {
    const v = spec.context?.[k];
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new Error(`defineHarness(${spec.name}): context.${k} must be a positive integer`);
  }
  for (const [id, p] of Object.entries(spec.phases)) {
    if (p.kind === "code") {
      if (typeof p.run !== "function") throw new Error(`defineHarness(${spec.name}): code phase ${id} needs run()`);
      continue;
    }
    if (!p.submit?.name || p.submit.schema?.properties === undefined) throw new Error(`defineHarness(${spec.name}): phase ${id} needs a submit tool with a schema`);
    if (typeof p.next !== "function") throw new Error(`defineHarness(${spec.name}): phase ${id} needs next()`);
  }
  return Object.freeze({ spec });
}

export function isCodePhase<I, C extends Record<string, unknown>, S>(p: Phase<I, C, S>): p is CodePhase<I, C, S> {
  return p.kind === "code";
}
