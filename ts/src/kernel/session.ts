import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { hash } from "../core/jcs.ts";
import type { Event, Message, ToolCallPart, ToolSpec } from "../core/types.ts";
import { DurableContext, UnknownOutcome } from "../durable/context.ts";
import { FileJournalStore, type JournalStore } from "../durable/journal.ts";
import { recordRunEnv } from "../env/probe.ts";
import { CaseFile, PhaseFailed, submitTool, type Profile } from "../harnesses/common.ts";
import { openMemory, type CheckCalibration, type CheckStat, type Memory, type MemoryMode } from "../memory/index.ts";
import { runToolCall } from "../runtime/loop.ts";
import { createRedactor, identityRedactor, type Redactor } from "../runtime/redact.ts";
import type { Tool } from "../runtime/tool.ts";
import { LocalSandbox, type Sandbox } from "../sandbox/sandbox.ts";
import { loadSkillPack, type Skill, type SkillPack } from "../skills/index.ts";
import { BlobStore } from "../storage/index.ts";
import { DEFAULT_CONTEXT, DEFAULT_SKILLS_ROOT, servedSkills, skillIndexText, skillsHash, type ContextSettings } from "./integration.ts";
import {
  DONE,
  isCodePhase,
  type AgentPhase,
  type Budgets,
  type CheckPolicy,
  type DomainEvent,
  type Driver,
  type GuardDecision,
  type Harness,
  type Next,
  type RunOutcome,
  type SessionContext,
  type Support,
  type ToolCallRecord,
} from "./harness.ts";
import { coercePayload, validatePayload } from "./schema.ts";
import { decide, type Decider } from "./decisions.ts";

/**
 * HarnessSession (design doc 15 §3): one run of one harness over one
 * workspace. The service-ready core: an external agent drives it with
 * `callTool` / `submit` / `verify` / `finish`, each carrying a client
 * `requestId`; the embedded driver drives it through the driver API
 * (`tools`, `guard`, `submitTool`, `settle`) from inside the model loop.
 *
 * Durability (doc 15 §5). One journal, one mechanism: deterministic
 * re-execution over the journal (DurableContext positional replay).
 * - Embedded: the driver's model loop is the orchestration; model calls and
 *   tool calls are activities, so re-running the driver replays them.
 * - Service: the agent is outside and not replayable, so each request is
 *   journaled first as a command (`signal.received`, signal
 *   `session.request`). Opening a session re-dispatches the recorded commands
 *   in order through the same code: the state, and every recorded response,
 *   is the fold of the journal. A retried `requestId` returns the recorded
 *   response without re-executing anything.
 */

export type SessionState = "active" | "succeeded" | "failed" | "abandoned" | "suspended";

export type OpenOptions<I> = {
  /** The workspace (repository root). */
  repo: string;
  /** Required for a new run. On resume it may be omitted: it is read from the run dir. */
  input?: I;
  runId?: string;
  profile?: Profile;
  /** Default: a LocalSandbox over `repo`. */
  sandbox?: Sandbox;
  /** Secret redaction. Default `createRedactor()` over the host environment; `false` disables. */
  redaction?: Redactor | false;
  /** Who drives the session. Default `"service"`. Recorded in `run.started`; a run keeps its driver. */
  driver?: Driver;
  /** Driver metadata for `run.started` (e.g. the embedded driver's models). */
  manifest?: Record<string, unknown>;
  /** Live objects the recipe needs that are not data (an issue tracker, a source provider, child adapters). Not persisted: pass them on every open. */
  resources?: Record<string, unknown>;
  /** Run directory. Default `<repo>/.harness/runs/<runId>`. */
  runDir?: string;
  /** Crash injection: die after this many new journal appends (tests and evals). */
  crashAfterAppends?: number;
  /**
   * Inspect an existing run without changing it (host pre-tool hooks, doc 14 §3.4):
   * the journal is folded but never appended to or truncated, case.json is not
   * rewritten, a request the journal ends inside is left unfinished, and
   * requests are refused. Use `checkGuards` and the read API.
   */
  readOnly?: boolean;
  /**
   * Override the harness's `memory.mode` (a benchmark pins `"frozen"` or ablates with `"off"`).
   * Only for harnesses that set `memory`. Recorded in `run.started`; a run keeps its mode.
   */
  memoryMode?: MemoryMode;
  /** Skill pack root, overriding the harness's `skills.root` and the repo default. Relative to `repo`. */
  skillsRoot?: string;
  /** Override the harness's `context.budgetTokens`. Recorded in `run.started`; a run keeps its budget. */
  contextBudgetTokens?: number;
};

/**
 * What the embedded driver needs to run the integrated path (any of the
 * harness's `skills`, `memory`, `context`, `tools` set). Fixed for the run.
 */
export type Integration = {
  context: { budgetTokens: number; clearAfterTurns: number; offloadChars: number; clearBatch: number };
  deferAbove?: { tools?: number; schemaTokens?: number };
  /** The served skills' index (`## Skills` + one line per skill), or "". */
  skillIndex: string;
  /** Notes this run proposes are marked untrusted. */
  untrustedInput: boolean;
  /** Offloaded tool outputs: `<runDir>/../../blobs` (`.harness/blobs` for the default run dir). */
  blobs: BlobStore;
};

/** What an agent needs to work on the current phase. */
export type PhaseView = {
  /** The phase definition. */
  id: string;
  /** This entry's label in the journal and the `[phase:…]` tag (the id unless the transition named one). */
  label: string;
  attempt: number;
  /** Driver role (model) for the phase. */
  role: string;
  /** System prompt. */
  instructions: string;
  /** The entry brief: the first message of this phase entry. */
  brief: string;
  /** The last gate feedback in this entry, if an attempt failed. */
  feedback?: string;
  tools: ToolSpec[];
  submit: { name: string; description: string; input_schema: Record<string, unknown> };
  budgets: Budgets;
};

export type SubmitResult =
  /** Gates passed; `next` is the new current phase, or null when the run ended (see `status()`). */
  | { status: "accepted"; phase: string; next: string | null; state: SessionState }
  /** The payload failed the schema or the validator; the same attempt continues. */
  | { status: "rejected"; phase: string; attempt: number; feedback: string }
  /** A gate failed; a new attempt of the same phase has started. */
  | { status: "feedback"; phase: string; attempt: number; feedback: string }
  /** The run ended as failed (attempts exhausted, a transition or code phase failed). */
  | { status: "failed"; phase: string; reason: string };

export type ToolResult = { content: string; is_error: boolean };

export type VerifyReport = { ok: boolean; checks: Array<{ id: string; ok: boolean; details?: Record<string, unknown> }> };

export type SessionOutcome = { state: SessionState; reason?: string; data?: Record<string, unknown> };

export type GateRecord = { phase: string; gate: string; pass: boolean };

export type SessionStatus<C> = {
  runId: string;
  harness: string;
  version: string;
  driver: Driver;
  profile: Profile;
  state: SessionState;
  phase: string | null;
  label: string | null;
  attempt: number | null;
  reason?: string;
  /** Every gate and integrity verdict so far, in order. */
  gates: GateRecord[];
  case: C;
  /** Skills that drive the current phase (harnesses with `skills`, while a phase is active): what a host agent should load. */
  skills?: string[];
};

/** A `requestId` was reused for a different request. */
export class RequestConflict extends Error {
  readonly requestId: string;
  constructor(requestId: string) {
    super(`requestId ${requestId} was already used for a different request`);
    this.name = "RequestConflict";
    this.requestId = requestId;
  }
}

/** How a driver closes an attempt. The embedded driver passes the loop transcript so hooks can read `s.toolCalls`. */
export type Attempt = { outcome: string; steps: number; payload?: unknown; messages?: Message[] };

type RequestOp = "call_tool" | "submit" | "verify" | "finish";
/** One submission of a phase entry, kept so the best one can be submitted when retries run out. */
type Try = { attempt: number; payload: unknown; hash: string; hard: number; soft: number; doubts: number; rejected: { gate: string; kind: string }[] };
type Cur = {
  id: string;
  label: string;
  attempt: number;
  brief: string;
  calls: number;
  log: ToolCallRecord[];
  feedback?: string;
  /** Submissions so far in this entry. */
  tries: Try[];
  /** Rejections per `gate|kind` in this entry (escalation). */
  rejections: Map<string, number>;
  /** Feedback rounds spent on soft failures only. */
  softRounds: number;
};
/** A blocking or soft failure of one gate on one submission. */
type Failure = { gate: string; kind: string; hard: boolean; feedback: string };

const CHECK_DEFAULTS: Required<CheckPolicy> = { minSamples: 8, minPrecision: 0.5, record: true };
type SessionFile = { harness: string; version: string; driver: Driver; profile: Profile; input: unknown };
type SkillSet = { harness: string; pack: SkillPack; served: Skill[] };
type Resolved = { input: unknown; runId: string; runDir: string; driver: Driver; profile: Profile; started: Record<string, unknown> | undefined };

const DOMAIN_EVENTS: ReadonlySet<string> = new Set<DomainEvent>(["approval.requested", "approval.resolved", "agent.delegated", "agent.returned", "memory.read", "memory.write", "budget.warning", "error"]);
const SESSION_FILE = "session.json";
const REQUEST_SIGNAL = "session.request";

export class HarnessSession<I = any, C extends Record<string, unknown> = any, S = any> {
  readonly harness: Harness<I, C, S>;
  readonly runId: string;
  readonly runDir: string;
  readonly driver: Driver;
  readonly profile: Profile;
  readonly input: I;
  readonly sandbox: Sandbox;
  readonly redactor: Redactor;
  private readonly ctx: DurableContext;
  private readonly store: JournalStore;
  private readonly kase: CaseFile<C>;
  private readonly state: S;
  private readonly sctx: SessionContext<I, C, S>;
  private readonly extraManifest: Record<string, unknown>;
  private readonly resources: Record<string, unknown>;
  private cur: Cur | null = null;
  private phaseId: string | null = null;
  private label: string | null = null;
  private end: SessionOutcome | null = null;
  private readonly toolCache = new Map<string, Tool[]>();
  private readonly requests = new Map<string, { fingerprint: string; result: unknown }>();
  private readonly gateLog: GateRecord[] = [];
  /** Support of the last accepted submission per phase label. */
  private readonly supportLog = new Map<string, Support>();
  /** Gate calibration read from memory at boot (empty without memory or with `checks: false`). */
  private calibration: CheckCalibration = {};
  /** Every rejection of the run with the payload it judged, and every payload accepted with full support (run-level labels). */
  private readonly rejectionLog: { phase: string; gate: string; kind: string; hash: string; labelled: boolean }[] = [];
  private readonly verifiedLog = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly readOnly: boolean;
  private opened = false;
  /** The run's memory (mode "off" unless the harness sets `memory`). Reads are journaled on the session's context. */
  readonly memory: Memory;
  private readonly skillSet: SkillSet | null;
  private readonly integrated: Integration | null;
  /** `run.started` fields for the integration (memory snapshot, skills hash, context settings). */
  private readonly integrationManifest: Record<string, unknown>;
  /** Answers the run's decision points (spec.decisions); undefined keeps the kernel's fixed behaviour. */
  readonly decider: Decider | undefined;

  /**
   * Create a session, or resume the run in its run dir. Records the
   * environment (`env.json`), journals `run.started`, runs `setup` and enters
   * the first phase; on resume all of that replays from the journal, and in
   * service mode every recorded request is re-dispatched (an interrupted
   * request is completed here, so its retry finds the result).
   */
  static async open<I, C extends Record<string, unknown>, S>(harness: Harness<I, C, S>, opts: OpenOptions<I>): Promise<HarnessSession<I, C, S>> {
    const spec = harness.spec;
    let runId = opts.runId;
    if (!runId) {
      if (opts.input === undefined) throw new Error("HarnessSession.open: a new run needs `input` (or pass the `runId` of an existing run)");
      runId = spec.runId?.(opts.input, opts.repo) ?? `${spec.name}-${hash({ input: opts.input, repo: opts.repo }).slice(0, 12)}`;
    }
    const runDir = opts.runDir ?? join(opts.repo, ".harness", "runs", runId);
    const saved = readSessionFile(join(runDir, SESSION_FILE));
    if (opts.readOnly && !saved) throw new Error(`HarnessSession.open: run ${runId} does not exist`);
    if (saved && saved.harness !== spec.name) throw new Error(`run ${runId} belongs to harness ${saved.harness}, not ${spec.name}`);
    if (saved && opts.driver && opts.driver !== saved.driver) throw new Error(`run ${runId} is driven by the ${saved.driver} driver; it cannot be reopened for ${opts.driver}`);
    if (saved && opts.profile && opts.profile !== saved.profile) throw new Error(`run ${runId} runs the ${saved.profile} profile; it cannot be reopened as ${opts.profile}`);
    const input = (opts.input ?? saved?.input) as I | undefined;
    if (input === undefined) throw new Error(`HarnessSession.open: run ${runId} does not exist; pass \`input\` to start it`);
    const driver = opts.driver ?? saved?.driver ?? "service";
    const profile = opts.profile ?? saved?.profile ?? spec.defaultProfile ?? "standard";
    const journalPath = join(runDir, "journal.jsonl");
    const store = opts.readOnly ? new ReadOnlyJournal(journalPath) : new FileJournalStore(journalPath);
    const recorded = store.load();
    if (!saved) {
      mkdirSync(runDir, { recursive: true });
      const file: SessionFile = { harness: spec.name, version: spec.version, driver, profile, input };
      writeFileSync(join(runDir, SESSION_FILE), `${JSON.stringify(file, null, 2)}\n`);
    }
    // The recorded run.started pins the run's integration settings (memory mode and snapshot, skills hash, context budget).
    const started = recorded[0]?.type === "run.started" ? recorded[0].data : undefined;
    const session = new HarnessSession<I, C, S>(harness, { ...opts, input, runId, runDir, driver, profile, started }, store);
    try {
      await session.boot();
      if (driver === "service") {
        for (const e of recorded) if (isRequest(e)) await session.dispatch(e.data);
      }
    } catch (err) {
      // Read-only: the fold reached the end of the journal inside a request (its owner is still running it). Stop there.
      if (!(err instanceof ReadOnlyStop)) throw err;
    }
    session.opened = true;
    return session;
  }

  private constructor(harness: Harness<I, C, S>, opts: OpenOptions<I> & Resolved & { input: I }, store: JournalStore) {
    this.harness = harness;
    this.runId = opts.runId;
    this.runDir = opts.runDir;
    this.driver = opts.driver;
    this.profile = opts.profile;
    this.input = opts.input;
    this.store = store;
    this.ctx = new DurableContext(store, { runId: opts.runId, ...(opts.crashAfterAppends !== undefined ? { crashAfterAppends: opts.crashAfterAppends } : {}) });
    this.sandbox = opts.sandbox ?? new LocalSandbox(opts.repo);
    this.redactor = opts.redaction === false ? identityRedactor : (opts.redaction ?? createRedactor());
    this.extraManifest = opts.manifest ?? {};
    this.resources = opts.resources ?? {};
    this.kase = new CaseFile<C>(this.ctx, join(this.runDir, "case.json"), harness.spec.case(opts.input, opts.profile));
    this.readOnly = opts.readOnly === true;
    if (this.readOnly) this.kase.flush = () => {};
    this.state = harness.spec.state(opts.input);
    this.decider = harness.spec.decisions?.(opts.input);
    const manifest: Record<string, unknown> = {};
    this.skillSet = this.loadSkills(opts, manifest);
    this.memory = this.attachMemory(opts, manifest);
    this.integrated = this.resolveIntegration(opts, manifest);
    this.integrationManifest = manifest;
    this.sctx = this.makeContext();
  }

  /** Load the skill pack once. On resume the recorded hash is kept; an embedded run refuses a changed pack (its prompts would differ). */
  private loadSkills(opts: OpenOptions<I> & Resolved, manifest: Record<string, unknown>): SkillSet | null {
    const spec = this.harness.spec;
    if (!spec.skills) return null;
    const given = opts.skillsRoot ?? spec.skills.root;
    const root = given === undefined ? DEFAULT_SKILLS_ROOT : isAbsolute(given) ? given : resolve(opts.repo, given);
    const pack = loadSkillPack(root);
    const served = servedSkills(pack, spec.skills.harness);
    const recorded = opts.started?.["skills"] as { hash?: string } | undefined;
    if (recorded) {
      const now = skillsHash(root, served);
      if (recorded.hash !== now && this.driver === "embedded" && !this.readOnly) {
        throw new Error(`run ${this.runId}: the ${spec.skills.harness} skills changed since the run started (recorded ${recorded.hash}, now ${now}); restore them or start a new run`);
      }
      manifest["skills"] = recorded;
    } else {
      manifest["skills"] = { harness: spec.skills.harness, hash: skillsHash(root, served), count: served.length };
    }
    return { harness: spec.skills.harness, pack, served };
  }

  /** Open memory on the session's durable context. A resumed run keeps its recorded mode; a frozen one must find the same snapshot. */
  private attachMemory(opts: OpenOptions<I> & Resolved, manifest: Record<string, unknown>): Memory {
    const spec = this.harness.spec;
    if (!spec.memory) return openMemory({ root: opts.repo, harness: spec.name, mode: "off" });
    const recorded = opts.started?.["memory"] as { mode: MemoryMode; snapshot: string } | undefined;
    if (recorded && opts.memoryMode !== undefined && opts.memoryMode !== recorded.mode) {
      throw new Error(`run ${this.runId} runs with memory mode ${recorded.mode}; it cannot be reopened with memory mode ${opts.memoryMode}`);
    }
    const mode = recorded?.mode ?? opts.memoryMode ?? spec.memory.mode ?? "live";
    const memory = openMemory({ root: opts.repo, harness: spec.name, mode, ctx: this.ctx, ...(mode === "frozen" && recorded ? { expectSnapshot: recorded.snapshot } : {}) });
    // The snapshot id comes from the memory engine; `boot()` fills it in before `run.started` is written.
    manifest["memory"] = recorded ?? { mode, snapshot: "" };
    return memory;
  }

  /** Context and tool settings for the embedded driver, when the harness opts into any platform package. */
  private resolveIntegration(opts: OpenOptions<I> & Resolved, manifest: Record<string, unknown>): Integration | null {
    const spec = this.harness.spec;
    if (!spec.skills && !spec.memory && !spec.context && !spec.tools) return null;
    const recorded = opts.started?.["context"] as ContextSettings | undefined;
    if (recorded && opts.contextBudgetTokens !== undefined && opts.contextBudgetTokens !== recorded.budget_tokens) {
      throw new Error(`run ${this.runId} runs with a context budget of ${recorded.budget_tokens} tokens; it cannot be reopened with ${opts.contextBudgetTokens}`);
    }
    const c = { ...spec.context, ...(spec.context?.forInput?.(opts.input) ?? {}) };
    const settings: ContextSettings = recorded ?? {
      budget_tokens: opts.contextBudgetTokens ?? c.budgetTokens ?? DEFAULT_CONTEXT.budgetTokens,
      clear_after_turns: c.clearAfterTurns ?? DEFAULT_CONTEXT.clearAfterTurns,
      offload_chars: c.offloadChars ?? DEFAULT_CONTEXT.offloadChars,
      ...(c.clearBatch && c.clearBatch > 1 ? { clear_batch: c.clearBatch } : {}),
    };
    manifest["context"] = settings;
    return {
      context: { budgetTokens: settings.budget_tokens, clearAfterTurns: settings.clear_after_turns, offloadChars: settings.offload_chars, clearBatch: settings.clear_batch ?? 1 },
      ...(spec.tools?.deferAbove ? { deferAbove: spec.tools.deferAbove } : {}),
      skillIndex: this.skillSet ? skillIndexText(this.skillSet.served) : "",
      untrustedInput: spec.memory?.untrustedInput === true,
      blobs: new BlobStore(join(this.runDir, "..", "..", "blobs")),
    };
  }

  /* ------------------------------- read API -------------------------------- */

  /** The current agent phase, or null when the run is not active. */
  currentPhase(): PhaseView | null {
    const cur = this.cur;
    if (!cur || this.end) return null;
    const p = this.agentPhase(cur.id);
    const schema = submitTool(p.submit.name, p.submit.description, p.submit.schema).spec.input_schema;
    return {
      id: cur.id,
      label: cur.label,
      attempt: cur.attempt,
      role: p.role ?? "main",
      instructions: typeof p.instructions === "string" ? p.instructions : p.instructions(this.sctx),
      brief: cur.brief,
      ...(cur.feedback !== undefined ? { feedback: cur.feedback } : {}),
      tools: this.toolsFor(cur.id),
      submit: { name: p.submit.name, description: p.submit.description, input_schema: schema },
      budgets: this.budgets(cur.id),
    };
  }

  /** Tool specs of a phase (default: the current one), without the submit tool. */
  toolsFor(phase?: string): ToolSpec[] {
    const id = phase ?? this.cur?.id;
    if (!id) return [];
    return this.tools(id).map((t) => t.spec);
  }

  status(): SessionStatus<C> {
    const spec = this.harness.spec;
    return {
      runId: this.runId,
      harness: spec.name,
      version: spec.version,
      driver: this.driver,
      profile: this.profile,
      state: this.end?.state ?? "active",
      phase: this.end ? null : (this.cur?.id ?? null),
      label: this.end ? null : (this.cur?.label ?? null),
      attempt: this.end ? null : (this.cur?.attempt ?? null),
      ...(this.end?.reason !== undefined ? { reason: this.end.reason } : {}),
      gates: this.gateLog.map((g) => ({ ...g })),
      case: structuredClone(this.kase.data),
      ...(this.skillSet && this.cur && !this.end ? { skills: this.skillsFor(this.cur.id).map((k) => k.name) } : {}),
    };
  }

  /** The skills that drive a phase (default: the current one): the harness's own, then shared. Empty without `skills`. */
  skillsFor(phase?: string): Skill[] {
    const id = phase ?? this.phaseId;
    if (!this.skillSet || !id) return [];
    return this.skillSet.pack.forPhase(this.skillSet.harness, id);
  }

  /** True while the run has a phase to work on. */
  get active(): boolean {
    return this.end === null;
  }

  /** The run's journal as recorded so far. */
  events(): Event[] {
    return this.store.load();
  }

  /** The outcome so far (`active` until the run ends). */
  outcome(): SessionOutcome {
    return this.end ? structuredClone(this.end) : { state: "active" };
  }

  /* ------------------------------ service API ------------------------------ */

  /**
   * Run one of the current phase's tools for an external agent: guards, then
   * the tool as a journaled activity with its effect class, then redaction
   * and truncation, exactly as the embedded loop runs tools.
   */
  callTool(name: string, input: unknown, opts: { requestId: string }): Promise<ToolResult> {
    return this.request(opts.requestId, "call_tool", { name, input });
  }

  /** Hand in the current phase's output: schema validation, then the gates, then advance or feedback. */
  submit(payload: unknown, opts: { requestId: string }): Promise<SubmitResult> {
    return this.request(opts.requestId, "submit", { payload });
  }

  /**
   * Run the harness's integrity backstops now (e.g. protected files unchanged
   * since their snapshot). In service mode the agent edits files with its own
   * tools, so these checks, and the gates, are the guarantee.
   */
  verify(opts: { requestId?: string } = {}): Promise<VerifyReport> {
    return this.request(opts.requestId ?? `verify-${randomUUID()}`, "verify", {});
  }

  /** End the session. A run that is still active ends as `abandoned`. Returns the outcome. */
  finish(opts: { requestId?: string; reason?: string } = {}): Promise<SessionOutcome> {
    if (this.driver === "embedded") {
      return this.exclusive(async () => {
        if (!this.end) await this.guarded(() => this.finishRun("abandoned", opts.reason ?? `finished during ${this.phaseId ?? "setup"}`));
        return this.outcome();
      });
    }
    return this.request(opts.requestId ?? `finish-${randomUUID()}`, "finish", opts.reason !== undefined ? { reason: opts.reason } : {});
  }

  /* ------------------------------- driver API ------------------------------ */

  /** The run's durable context. Drivers run their loop on it; recipes never touch it. */
  get context(): DurableContext {
    return this.ctx;
  }

  /** Settings for the integrated embedded path, or null when the harness opts into no platform package (the legacy path). */
  get integration(): Integration | null {
    return this.integrated;
  }

  /** Runtime tools of a phase (default: the current one), built once per session from the phase's factory. */
  tools(phase?: string): Tool[] {
    const id = phase ?? this.cur?.id;
    if (!id) return [];
    let tools = this.toolCache.get(id);
    if (!tools) {
      tools = this.agentPhase(id).tools?.(this.sctx) ?? [];
      this.toolCache.set(id, tools);
    }
    return tools;
  }

  /** The terminal submit tool of the current phase, as the embedded loop offers it to the model. */
  submitTool(phase?: string): Tool {
    const id = phase ?? this.cur?.id;
    if (!id) throw new Error("no active phase");
    const s = this.agentPhase(id).submit;
    const base = submitTool(s.name, s.description, s.schema, s.validate);
    const repair = s.repair ? (x: unknown) => s.repair!(x, this.input) : (x: unknown) => x;
    // The whole schema is checked for both drivers: a service client is arbitrary, and a model the harness
    // was not tuned on sends wrong shapes too (a list as a quoted string). Unambiguous shapes are repaired
    // first (coercePayload; `settle` applies the same repair to the payload the gates see).
    const embedded = this.driver === "embedded";
    return {
      ...base,
      async run(input, c) {
        const fixed = repair(coercePayload(base.spec.input_schema, input));
        const problem = validatePayload(base.spec.input_schema, fixed);
        if (problem) return { content: `Not accepted: ${problem}${embedded ? `. Send the fields exactly as the tool's schema describes, then call ${s.name} again.` : ""}`, is_error: true };
        return base.run(fixed, c);
      },
    };
  }

  /**
   * Ask the current phase's guards about a call without running it or
   * journaling anything (a host's pre-tool hook, doc 14 §3.4). The call uses
   * this harness's tool names and inputs. No active phase: no decision.
   */
  checkGuards(call: { name: string; input: unknown }): Promise<GuardDecision> {
    if (!this.cur || this.end) return Promise.resolve({});
    return this.guard({ type: "tool_call", id: "guard-check", name: call.name, input: call.input });
  }

  /** Pre-tool policy for a call in the current phase: global guards, then the phase's. First denial wins. */
  async guard(call: ToolCallPart): Promise<GuardDecision> {
    const phase = this.cur ? this.agentPhase(this.cur.id) : undefined;
    for (const g of [...(this.harness.spec.guards ?? []), ...(phase?.guards ?? [])]) {
      const d = await g(call, this.sctx);
      if (d.deny !== undefined) return d;
    }
    return {};
  }

  /**
   * Close the current attempt (driver API): journal `phase.finished`, then
   * run the gates on the payload. A failed gate opens a new attempt (or fails
   * the run when attempts are exhausted); passing gates accept the payload and
   * move to the next phase, running any code phases on the way.
   */
  settle(attempt: Attempt): Promise<SubmitResult> {
    const phase = this.cur?.label ?? "?";
    return this.guarded(() => this.settleAttempt(attempt), (reason) => ({ status: "failed", phase, reason }));
  }

  /* -------------------------------- internals ------------------------------ */

  private makeContext(): SessionContext<I, C, S> {
    const self = this;
    const spec = this.harness.spec;
    return {
      harness: spec.name,
      runId: this.runId,
      runDir: this.runDir,
      input: this.input,
      profile: this.profile,
      driver: this.driver,
      sandbox: this.sandbox,
      redact: this.redactor,
      resource: <T>(name: string): T => {
        if (!(name in this.resources)) throw new Error(`${spec.name}: resource "${name}" was not passed to HarnessSession.open`);
        return this.resources[name] as T;
      },
      get resumed() {
        return self.ctx.resumed;
      },
      case: this.kase,
      state: this.state,
      get phase() {
        return self.phaseId;
      },
      get label() {
        return self.label;
      },
      get attempt() {
        return self.cur?.attempt ?? 1;
      },
      get toolCalls() {
        return self.cur?.log ?? [];
      },
      get memory() {
        return self.memory;
      },
      get skills() {
        return self.skillsFor();
      },
      step: (name, input, fn, opts) => this.ctx.activity(name, input, fn, opts),
      verdict: (gate, pass, evidence, phase) => this.recordVerdict(phase ?? this.label ?? "run", gate, pass, evidence),
      support: (phase) => this.supportLog.get(phase ?? this.label ?? ""),
      decide: (point, obs) => decide(this.ctx, this.decider, point, obs),
      event: (type, data) => {
        if (!DOMAIN_EVENTS.has(type)) throw new Error(`${spec.name}: ${type} is a kernel lifecycle event; recipes may write ${[...DOMAIN_EVENTS].join(", ")}`);
        this.ctx.emit(type, data);
      },
    };
  }

  private async boot(): Promise<void> {
    const spec = this.harness.spec;
    const envHash = await recordRunEnv(this.runDir, this.sandbox);
    // Pin memory: a new run records the snapshot it reads; a resumed frozen run checks it still exists.
    const mem = this.integrationManifest["memory"] as { mode: MemoryMode; snapshot: string } | undefined;
    if (mem && spec.memory) {
      const snapshot = await this.memory.snapshot();
      if (mem.snapshot === "") mem.snapshot = snapshot;
    }
    this.ctx.emit("run.started", {
      harness: spec.name,
      version: spec.version,
      profile: this.profile,
      ...(spec.manifest?.(this.sctx) ?? {}),
      ...this.extraManifest,
      ...this.integrationManifest,
      driver: this.driver,
      sandbox: this.sandbox.driver,
      env_hash: envHash,
    });
    await this.guarded(async () => {
      if (spec.memory && spec.checks !== false && this.memory.mode !== "off") this.calibration = await this.memory.checks.calibration();
      await spec.setup?.(this.sctx);
      await this.enter(typeof spec.start === "function" ? spec.start(this.sctx) : spec.start);
    });
  }

  /** Follow transitions: run code phases until an agent phase is entered or the run ends. */
  private async enter(next: Next): Promise<void> {
    let n = next;
    for (;;) {
      if (n === DONE) return this.finishRun("success");
      const { to, brief, label } = typeof n === "string" ? { to: n, brief: undefined, label: undefined } : n;
      const phase = this.harness.spec.phases[to];
      if (!phase) throw new Error(`${this.harness.spec.name}: transition to unknown phase ${to}`);
      this.phaseId = to;
      this.label = label ?? to;
      if (isCodePhase(phase)) {
        this.cur = null;
        n = await phase.run(this.sctx);
        continue;
      }
      const b = brief ?? phase.brief?.(this.sctx);
      if (b === undefined) throw new Error(`${this.harness.spec.name}: phase ${to} has no brief and the transition gave none`);
      this.cur = { id: to, label: this.label, attempt: 1, brief: b, calls: 0, log: [], tries: [], rejections: new Map(), softRounds: 0 };
      this.ctx.emit("phase.started", { phase: this.label });
      return;
    }
  }

  private async settleAttempt(attempt: Attempt): Promise<SubmitResult> {
    const cur = this.cur;
    if (!cur || this.end) throw new Error("settle: no active phase");
    const phase = this.agentPhase(cur.id);
    if (attempt.messages) cur.log = toolCallsOf(attempt.messages);
    this.ctx.emit("phase.finished", { phase: cur.label, outcome: attempt.outcome, steps: attempt.steps });
    if (attempt.payload === undefined) throw new PhaseFailed(cur.label, `ended with ${attempt.outcome} without calling ${phase.submit.name}`);
    const coerced = coercePayload(submitTool(phase.submit.name, phase.submit.description, phase.submit.schema).spec.input_schema, attempt.payload);
    const payload = phase.submit.repair ? phase.submit.repair(coerced, this.input) : coerced;
    const max = this.budgets(cur.id).maxAttempts ?? 1;
    const failures: Failure[] = [];
    // Doubts: checks that could not run, advisory (calibrated) failures and failures a decider accepted.
    let doubts = 0;
    const payloadHash = hash(payload ?? null);
    for (const gate of phase.gates ?? []) {
      const r = await gate.check(this.sctx, payload);
      if (r.pass) {
        this.recordVerdict(cur.label, gate.id, true, r.evidence);
        continue;
      }
      const given = r.kind ?? (typeof r.evidence?.["kind"] === "string" ? (r.evidence["kind"] as string) : undefined);
      const kind = given ?? "failed";
      if (r.inconclusive) {
        this.recordVerdict(cur.label, gate.id, false, { ...r.evidence, kind, status: "inconclusive" });
        doubts++;
        continue;
      }
      const hard = r.hard ?? gate.hard ?? true;
      if (this.advisory(gate.id, kind)) {
        const c = this.calibration[`${gate.id}|${kind}`]!;
        this.recordVerdict(cur.label, gate.id, false, { ...r.evidence, kind, hard, status: "advisory", calibration: c });
        doubts++;
        continue;
      }
      this.recordVerdict(cur.label, gate.id, false, { ...r.evidence, ...(given !== undefined ? { kind } : {}), ...(r.hard !== undefined || gate.hard !== undefined ? { hard } : {}) });
      this.rejectionLog.push({ phase: cur.label, gate: gate.id, kind, hash: payloadHash, labelled: phase.submitBest !== "latest" });
      // A decider may accept a soft failure; a hard one is objective evidence and is never waved through.
      const d = hard ? undefined : await decide(this.ctx, this.decider, "gate", { phase: cur.label, gate: gate.id, attempt: cur.attempt, maxAttempts: max, evidence: { ...(r.evidence ?? {}), ...(given !== undefined ? { kind } : {}) } });
      if (d?.action === "accept") {
        this.recordVerdict(cur.label, `${gate.id}.accepted`, true, { reason: d.reason });
        doubts++;
        continue;
      }
      failures.push({ gate: gate.id, kind, hard, feedback: r.feedback });
      if (hard) break;
    }
    const hardFails = failures.filter((f) => f.hard).length;
    cur.tries.push({ attempt: cur.attempt, payload, hash: payloadHash, hard: hardFails, soft: failures.length - hardFails, doubts, rejected: failures.map((f) => ({ gate: f.gate, kind: f.kind })) });
    if (failures.length === 0) return this.acceptPayload(cur, phase, payload, doubts > 0 ? "partial" : "verified");

    for (const f of failures) cur.rejections.set(`${f.gate}|${f.kind}`, (cur.rejections.get(`${f.gate}|${f.kind}`) ?? 0) + 1);
    const softOnly = hardFails === 0;
    if (softOnly) cur.softRounds++;
    const softRetries = phase.softRetries ?? 2;
    const out = cur.attempt >= max || (softOnly && cur.softRounds > softRetries);
    if (out) {
      const best = this.bestTry(cur, phase);
      if (best) {
        this.recordVerdict(cur.label, "best_attempt", true, { attempt: best.attempt, of: cur.attempt, soft_failures: best.soft, rejected: best.rejected });
        return this.acceptPayload(cur, phase, best.payload, best.soft > 0 ? "unverified" : "partial");
      }
      const f = failures[0]!;
      throw new PhaseFailed(cur.label, phase.exhausted?.(this.sctx) ?? `gate ${f.gate} still failing after ${cur.attempt} attempt(s)`);
    }
    const feedback = failures.map((f) => this.feedbackFor(cur, phase, f, softRetries)).join("\n\n");
    cur.attempt++;
    cur.calls = 0;
    cur.feedback = feedback;
    this.ctx.emit("phase.started", { phase: cur.label });
    return { status: "feedback", phase: cur.label, attempt: cur.attempt, feedback };
  }

  /** Accept a submission: record how well it is supported, run the phase's `accept`, and move on. */
  private async acceptPayload(cur: Cur, phase: AgentPhase<I, C, S>, payload: unknown, support: Support): Promise<SubmitResult> {
    this.supportLog.set(cur.label, support);
    if (support === "verified") this.verifiedLog.add(`${cur.label}|${hash(payload ?? null)}`);
    else this.recordVerdict(cur.label, "support", support !== "unverified", { support });
    await phase.accept?.(this.sctx, payload);
    await this.enter(await phase.next(this.sctx, payload));
    // A failing transition or code phase throws PhaseFailed (handled by settle); reaching here, the run is active or succeeded.
    const end = this.end as SessionOutcome | null;
    if (end) return { status: "accepted", phase: cur.label, next: null, state: end.state };
    return { status: "accepted", phase: cur.label, next: this.cur?.label ?? null, state: "active" };
  }

  /** The submission to fall back on: no hard failure, the fewest soft ones, then the fewest doubts, the latest on a tie. */
  private bestTry(cur: Cur, phase: AgentPhase<I, C, S>): Try | undefined {
    const mode = phase.submitBest ?? "best";
    if (mode === false) return undefined;
    const pool = (mode === "latest" ? cur.tries.slice(-1) : cur.tries).filter((t) => t.hard === 0);
    return pool.reduce<Try | undefined>((b, t) => (!b || t.soft < b.soft || (t.soft === b.soft && t.doubts <= b.doubts) ? t : b), undefined);
  }

  /** Feedback for one failure: the gate's own text, escalated from the second rejection of the same gate and kind. */
  private feedbackFor(cur: Cur, phase: AgentPhase<I, C, S>, f: Failure, softRetries: number): string {
    const n = cur.rejections.get(`${f.gate}|${f.kind}`) ?? 1;
    const parts: string[] = [];
    if (n >= 2) {
      const alt = phase.escalate?.(this.sctx, { gate: f.gate, kind: f.kind, hard: f.hard, count: n, feedback: f.feedback });
      parts.push(
        alt ??
          `[harness] The check ${f.gate} failed ${n} times for the same reason (${f.kind}). Repeating the same fix will not work: re-read the failing output, question the assumption behind your last change (including whether the check's evidence, such as a test you wrote, is itself wrong), and take a different route.`,
      );
    }
    parts.push(f.feedback);
    if (!f.hard) {
      const left = Math.max(0, softRetries - cur.softRounds);
      parts.push(left > 0 ? `[harness] This check is advisory: after ${left} more failing attempt(s) your best attempt is submitted as unverified.` : "[harness] This check is advisory: if it fails again, your best attempt is submitted as unverified.");
    }
    return parts.join("\n\n");
  }

  /** A (gate, kind) whose past rejections were mostly of work that was right: journaled, but it neither blocks nor retries. */
  private advisory(gate: string, kind: string): boolean {
    const spec = this.harness.spec;
    if (!spec.memory || spec.checks === false) return false;
    const p = { ...CHECK_DEFAULTS, ...(spec.checks ?? {}) };
    const c = this.calibration[`${gate}|${kind}`];
    return !!c && c.rejections >= p.minSamples && c.precision !== null && c.precision < p.minPrecision;
  }

  /**
   * This run's evidence about its own checks: a rejection of a payload that was later accepted with
   * every gate passing (the same work, judged right after all) is a false rejection. Phases whose
   * work lives outside the payload (`submitBest: "latest"`) are not labelled.
   */
  private runCheckStats(): CheckStat[] {
    const by = new Map<string, CheckStat>();
    for (const r of this.rejectionLog) {
      if (!r.labelled) continue;
      const key = `${r.gate}|${r.kind}`;
      const st = by.get(key) ?? { gate: r.gate, kind: r.kind, rejections: 0, false_rejections: 0, source: "run" as const };
      st.rejections++;
      if (this.verifiedLog.has(`${r.phase}|${r.hash}`)) st.false_rejections++;
      by.set(key, st);
    }
    return [...by.values()];
  }

  private async finishRun(outcome: RunOutcome, reason?: string): Promise<void> {
    const extra = (await this.harness.spec.teardown?.(this.sctx, { outcome, ...(reason !== undefined ? { reason } : {}) })) ?? {};
    await this.recordChecks();
    // Support is reported when some accepted submission was less than verified.
    const weak = [...this.supportLog.values()].some((v) => v !== "verified");
    this.ctx.emit("run.finished", { outcome, ...(reason !== undefined ? { reason } : {}), ...(weak ? { support: Object.fromEntries(this.supportLog) } : {}), ...extra });
    this.cur = null;
    this.phaseId = null;
    this.label = null;
    this.end = { state: outcome === "success" ? "succeeded" : outcome, ...(reason !== undefined ? { reason } : {}), data: extra };
  }

  /** Write this run's check tallies to memory (live memory, `checks.record` on). Journaled, so a resumed run does not write twice. */
  private async recordChecks(): Promise<void> {
    const spec = this.harness.spec;
    if (!spec.memory || spec.checks === false || this.memory.mode !== "live" || this.readOnly) return;
    if (!({ ...CHECK_DEFAULTS, ...(spec.checks ?? {}) }).record) return;
    const stats = this.runCheckStats();
    if (!stats.length) return;
    await this.ctx.activity(
      "checks.record",
      { stats },
      async () => ({ written: await this.memory.checks.record(stats, { run_id: this.runId, source: "agent", evidence: [`run:${this.runId}`], ts: new Date().toISOString() }) }),
      { effect: "idempotent_external" },
    );
  }

  /** Run `fn`; a PhaseFailed ends the run as failed, an UnknownOutcome suspends it (and is rethrown). */
  private async guarded<T>(fn: () => Promise<T>, onFail?: (reason: string) => T): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PhaseFailed) {
        await this.finishRun("failed", err.message);
        if (onFail) return onFail(err.message);
        return undefined as T;
      }
      if (err instanceof UnknownOutcome) this.end = { state: "suspended", reason: err.message };
      throw err;
    }
  }

  private recordVerdict(phase: string, gate: string, pass: boolean, evidence?: Record<string, unknown>): void {
    this.ctx.emit("verify.result", { phase, gate, pass, ...(evidence ?? {}) });
    this.gateLog.push({ phase, gate, pass });
  }

  private agentPhase(id: string): AgentPhase<I, C, S> {
    const p = this.harness.spec.phases[id];
    if (!p || isCodePhase(p)) throw new Error(`${this.harness.spec.name}: ${id} is not an agent phase`);
    return p;
  }

  private budgets(id: string): Budgets {
    const b = this.agentPhase(id).budgets;
    return typeof b === "function" ? b(this.profile, this.sctx) : b;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * The idempotent request path (service mode). A known requestId returns the
   * recorded response; a new one is journaled as a command, executed, and its
   * response remembered. Replay re-enters here with the recorded commands.
   */
  private request<T>(requestId: string, op: RequestOp, args: Record<string, unknown>): Promise<T> {
    if (this.driver !== "service") return Promise.reject(new Error(`${op}: this session is driven by the ${this.driver} driver; requests come from its loop`));
    if (typeof requestId !== "string" || requestId === "") return Promise.reject(new Error(`${op}: requestId is required`));
    if (this.readOnly && this.opened) return Promise.reject(new Error(`${op}: this session was opened read-only`));
    return this.exclusive(async () => {
      const fingerprint = hash({ op, args });
      const prior = this.requests.get(requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new RequestConflict(requestId);
        return structuredClone(prior.result) as T;
      }
      const inactive = this.inactiveResponse(op);
      if (inactive !== undefined) return inactive as T;
      this.ctx.emit("signal.received", { signal: REQUEST_SIGNAL, request_id: requestId, op, args });
      const result = await this.execute(requestId, op, args);
      this.requests.set(requestId, { fingerprint, result });
      return structuredClone(result) as T;
    });
  }

  /** Re-dispatch a recorded command (resume). */
  private dispatch(data: Record<string, unknown>): Promise<unknown> {
    return this.request(String(data["request_id"]), data["op"] as RequestOp, (data["args"] ?? {}) as Record<string, unknown>);
  }

  /** Responses for requests that need no journaling because the run is over. */
  private inactiveResponse(op: RequestOp): unknown {
    if (!this.end) return undefined;
    const why = `the run is ${this.end.state}${this.end.reason ? ` (${this.end.reason})` : ""}`;
    switch (op) {
      case "call_tool":
        return { content: `No active phase: ${why}.`, is_error: true } satisfies ToolResult;
      case "submit":
        return { status: "failed", phase: "", reason: `No active phase: ${why}.` } satisfies SubmitResult;
      case "finish":
        return this.outcome();
      case "verify":
        return undefined; // integrity checks stay available after the run ends
    }
  }

  private async execute(requestId: string, op: RequestOp, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "call_tool":
        return this.executeCallTool(requestId, String(args["name"]), args["input"]);
      case "submit":
        return this.executeSubmit(requestId, args["payload"]);
      case "verify":
        return this.executeVerify();
      case "finish":
        if (!this.end) await this.guarded(() => this.finishRun("abandoned", typeof args["reason"] === "string" ? args["reason"] : `finished during ${this.phaseId ?? "setup"}`));
        return this.outcome();
    }
  }

  private async executeCallTool(requestId: string, name: string, input: unknown): Promise<ToolResult> {
    const cur = this.cur!;
    cur.calls++;
    const call: ToolCallPart = { type: "tool_call", id: requestId, name, input };
    const tools = new Map(this.tools(cur.id).map((t) => [t.spec.name, t]));
    let out: ToolResult;
    if (!tools.has(name)) {
      // Not this phase's tool: journal the denial like any other tool result.
      const submitName = this.agentPhase(cur.id).submit.name;
      const content =
        name === submitName
          ? `Denied: ${name} is the phase's submission; use submit().`
          : `Denied: ${name} is not available in the ${cur.label} phase. Available: ${[...tools.keys()].sort().join(", ") || "none"}.`;
      this.ctx.emit("tool.call", { phase: cur.label, call_id: requestId, name, input });
      this.ctx.emit("tool.result", { phase: cur.label, call_id: requestId, is_error: true, content });
      out = { content, is_error: true };
    } else {
      out = await runToolCall(this.ctx, tools, call, { phase: cur.label, hooks: { beforeTool: (c) => this.guard(c) }, redact: this.redactor });
    }
    cur.log.push({ name, input, ...out });
    return out;
  }

  private async executeSubmit(requestId: string, payload: unknown): Promise<SubmitResult> {
    const cur = this.cur!;
    cur.calls++;
    const tool = this.submitTool(cur.id);
    const call: ToolCallPart = { type: "tool_call", id: requestId, name: tool.spec.name, input: payload };
    const out = await runToolCall(this.ctx, new Map([[tool.spec.name, tool]]), call, { phase: cur.label, redact: this.redactor });
    cur.log.push({ name: tool.spec.name, input: payload, ...out });
    if (out.is_error) return { status: "rejected", phase: cur.label, attempt: cur.attempt, feedback: out.content };
    return this.settle({ outcome: "submitted", steps: cur.calls, payload });
  }

  private async executeVerify(): Promise<VerifyReport> {
    const checks: VerifyReport["checks"] = [];
    for (const c of this.harness.spec.integrity ?? []) {
      const r = await c.check(this.sctx);
      this.recordVerdict(this.label ?? "run", `integrity.${c.id}`, r.ok, r.details);
      checks.push({ id: c.id, ok: r.ok, ...(r.details ? { details: r.details } : {}) });
    }
    return { ok: checks.every((c) => c.ok), checks };
  }
}

/** Tool calls and their results in a loop transcript, in order. */
function toolCallsOf(messages: Message[]): ToolCallRecord[] {
  const calls = new Map<string, ToolCallPart>();
  const out: ToolCallRecord[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === "tool_call") calls.set(p.id, p);
      else if (p.type === "tool_result") {
        const c = calls.get(p.call_id);
        if (c) out.push({ name: c.name, input: c.input, content: p.content.map((t) => t.text).join(""), is_error: p.is_error });
      }
    }
  }
  return out;
}

/** Thrown when a read-only session would append: the fold has reached the end of the journal. */
class ReadOnlyStop extends Error {}

/**
 * A journal another process owns. Loads complete lines only (a torn last line
 * is that process mid-append, so it is skipped, never truncated), drops a
 * trailing activity start without its completion (the owner is running that
 * activity now; replaying past it would run it here), and refuses appends.
 */
class ReadOnlyJournal implements JournalStore {
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  load(): Event[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((l) => l.trim() !== "");
    const events = lines.map((l) => JSON.parse(l) as Event);
    while (events.at(-1)?.type === "activity.started") events.pop();
    return events;
  }
  append(): void {
    throw new ReadOnlyStop("read-only session");
  }
}

function isRequest(e: Event): boolean {
  return e.type === "signal.received" && e.data["signal"] === REQUEST_SIGNAL;
}

function readSessionFile(path: string): SessionFile | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SessionFile;
  } catch {
    return undefined;
  }
}
