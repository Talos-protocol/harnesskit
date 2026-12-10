/**
 * HarnessKit harnesses from TypeScript, on the Rust engine (design doc 26).
 *
 * The engine (loop, context, checks, hooks, skills, shared memory, journal, sandbox) runs in
 * Rust; TypeScript supplies what you want to write in TypeScript: tools, checks, hooks, context,
 * where the result lands, a memory store, even the model call. The project's `harnesskit.toml`
 * (model, skills, policy, hooks, memory) applies here as it does in every agent.
 *
 *   const h = new Harness("analyze", { root: "data/", model: "openai-compatible:ollama/qwen3:8b", skills: ["skills/"] });
 *   h.tool("fx_rate", { description: "Exchange rate to EUR.", inputSchema: {...}, readOnly: true }, async ({ currency }) => "1 USD = 0.92 EUR");
 *   h.check("mentions_currency", (sub) => String(sub.answer).includes("USD") || "Say which currency the amount is in.");
 *   h.hook("before_tool", ({ input }) => (String(input.command).includes("kubectl") ? { deny: "Deploys go through CI." } : undefined), { tools: ["shell"] });
 *   const result = await h.run("What is the total amount of paid orders?");
 *
 * A run is a co-iterator: `h.start(task)` returns a Session whose `effects()` async generator
 * yields what the engine needs and takes the answer through `next(reply)`. `run` is that loop
 * with the handlers you registered. The engine runs in this process when the native extension
 * is built, else in a `harnesskit serve` child process; both speak the same messages.
 */

import { driverFor, HarnessError, PROTOCOL, type Driver, type Transport } from "./transport.ts";

export { closeServers, harnessBinary, HarnessError, loadNative, PROTOCOL, type Transport } from "./transport.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Effect = { kind: string; [k: string]: unknown };
export type Support = "verified" | "partial" | "unverified" | "rejected";

export type RunResult = {
  run_id: string;
  harness: string;
  model: string;
  outcome: "finished" | "exhausted" | "env_done" | "stopped" | "refused" | "error";
  support: Support | null;
  reason: string;
  steps: number;
  submission: Record<string, unknown> | null;
  landed: unknown;
  usage: Record<string, number>;
  environment: string;
  [k: string]: unknown;
};

/** A step result the engine accepts from a host model. */
export type StepResult = { message: { role: "assistant"; parts: Record<string, unknown>[] }; stop: "end_turn" | "tool_use" | "max_tokens" | "refusal"; usage: { input_tokens: number; output_tokens: number }; model?: string };

/** Throw from a host model function to say how the call failed (transient: retried; overflow: the context shrinks; unsupported: the feature is dropped). */
export class ModelError extends Error {
  readonly kind: "transient" | "overflow" | "unsupported" | "fatal";
  readonly feature: string | undefined;
  constructor(message: string, kind: "transient" | "overflow" | "unsupported" | "fatal" = "fatal", feature?: string) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
    this.feature = feature;
  }
  toReply() {
    return { error: { kind: this.kind, message: this.message, ...(this.feature ? { feature: this.feature } : {}) } };
  }
}

export const toolCall = (name: string, input: Record<string, unknown>, id = "call_1", text = ""): StepResult => ({
  message: { role: "assistant", parts: [...(text ? [{ type: "text", text }] : []), { type: "tool_call", id, name, input }] },
  stop: "tool_use",
  usage: { input_tokens: 0, output_tokens: 0 },
});
export const textReply = (text: string): StepResult => ({ message: { role: "assistant", parts: [{ type: "text", text }] }, stop: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } });

type MaybePromise<T> = T | Promise<T>;
export type ToolDecl = { description: string; inputSchema?: Record<string, unknown>; readOnly?: boolean; touches?: { arg: string; mode: "read" | "write" } };
export type ToolFn = (input: Record<string, any>) => MaybePromise<string | Record<string, unknown> | null | undefined | unknown>;
export type CheckFn = (submission: Record<string, any>) => MaybePromise<boolean | string | { pass: boolean; feedback?: string; kind?: string; hard?: boolean }>;

/** The points of a run a hook can act at. */
export type HookEvent = "run_start" | "before_model" | "after_model" | "before_tool" | "after_tool" | "before_submit" | "after_check" | "on_stuck" | "run_end";
/**
 * What a hook returns: nothing (no decision); a string (refuse, with that reason; for after_tool,
 * the replacement output); or an object: `deny` / `feedback` (refuse with a reason), `input` (a
 * rewritten tool input or submission), `output` (a replacement tool output), `context` (text added
 * for the model), `stop` (end the run).
 */
export type HookReply = void | null | undefined | boolean | string | { deny?: string; feedback?: string; input?: unknown; output?: string; context?: string; stop?: string; decision?: "allow" | "deny" | "ask"; reason?: string };
export type HookFn = (payload: Record<string, any>, event: HookEvent) => MaybePromise<HookReply>;

export type HarnessOptions = {
  root?: string;
  /** `<provider>:<model>` for the engine's adapters; with `h.model(fn)` it picks the profile. */
  model?: string;
  advisor?: string;
  profile?: Record<string, unknown>;
  transport?: Transport;
  plan?: boolean;
  review?: boolean;
  /** `shared` (the project's store and board, the default), `run` (notes within the run), `off`, or `host` (your memoryStore). */
  memory?: "shared" | "run" | "off" | "none" | "working_state" | "lessons" | "engine" | "host";
  /** Skill folders besides the project's (`.harness/skills`). */
  skills?: string[];
  /** Use the project's hooks and policy (default true). */
  projectHooks?: boolean;
  /** How this run appears to other agents on the board. */
  agent?: string;
  /** Where harnesskit.toml and the shared memory are, when the root is elsewhere. */
  project?: string;
  sandbox?: "auto" | "os" | "none";
  maxSteps?: number;
  runId?: string;
  seed?: number;
  trace?: boolean;
  corpus?: string;
  specDir?: string;
};

export class Session {
  private started = false;
  result: RunResult | undefined;
  private readonly d: Driver;
  constructor(d: Driver) {
    this.d = d;
  }

  /** Answer the pending effect and get the next one (the first call takes no reply). */
  async next(reply?: unknown): Promise<Effect> {
    const first = !this.started;
    this.started = true;
    const effect = (await this.d.next(reply, first)) as Effect;
    if (effect.kind === "done") this.result = effect["result"] as RunResult;
    return effect;
  }

  /** Effects until the run ends; pass each reply to the generator's `next(reply)`. Returns the result. */
  async *effects(): AsyncGenerator<Effect, RunResult, unknown> {
    let effect = await this.next();
    for (;;) {
      if (effect.kind === "done") return effect["result"] as RunResult;
      if (effect.kind === "error") throw new HarnessError(String(effect["message"] ?? "engine error"));
      const reply = yield effect;
      effect = await this.next(reply);
    }
  }

  /** Stop at the next step boundary; keep answering effects until the run ends. */
  cancel(): Promise<void> {
    return this.d.cancel();
  }
  close(): Promise<void> {
    return this.d.close();
  }
}

export class Harness {
  private readonly tools = new Map<string, { decl: Record<string, unknown>; fn: ToolFn }>();
  private readonly checks = new Map<string, { hard: boolean; fn: CheckFn }>();
  private readonly providers = new Map<string, (task: string, budgetTokens: number) => MaybePromise<string | null | undefined>>();
  private landFn: ((submission: Record<string, unknown>, support: Support, landed: unknown) => MaybePromise<unknown>) | undefined;
  private modelFn: ((request: Record<string, any>, role: string) => MaybePromise<StepResult>) | undefined;
  private store: { recall: (q: string, k: number) => MaybePromise<string[]>; remember: (l: Record<string, unknown>) => MaybePromise<unknown> } | undefined;
  private readonly hooks = new Map<string, { events: HookEvent[]; tools: string[]; failClosed: boolean; fn: HookFn }>();
  onEvent: ((event: Record<string, unknown>) => void) | undefined;

  private readonly harness: string | Record<string, unknown>;
  private readonly o: HarnessOptions;

  /** `harness`: a preset (solve, locate, answer, analyze, bare), a spec file path, or an inline spec. */
  constructor(harness: string | Record<string, unknown>, o: HarnessOptions = {}) {
    this.harness = harness;
    this.o = o;
  }

  tool(name: string, decl: ToolDecl, fn: ToolFn): this {
    this.tools.set(name, { decl: { name, description: decl.description, input_schema: decl.inputSchema ?? { type: "object", properties: {} }, read_only: decl.readOnly ?? false, ...(decl.touches ? { touches: decl.touches } : {}) }, fn });
    return this;
  }
  /** Return true to pass, or a string (the feedback). Hard only for objective evidence: a hard failure blocks acceptance. */
  check(id: string, fn: CheckFn, opts: { hard?: boolean } = {}): this {
    this.checks.set(id, { hard: opts.hard ?? false, fn });
    return this;
  }
  /** Context computed before the model starts. */
  provider(name: string, fn: (task: string, budgetTokens: number) => MaybePromise<string | null | undefined>): this {
    this.providers.set(name, fn);
    return this;
  }
  land(fn: (submission: Record<string, unknown>, support: Support, landed: unknown) => MaybePromise<unknown>): this {
    this.landFn = fn;
    return this;
  }
  /** Make the model calls yourself (any SDK, any provider). Throw ModelError to say how a call failed. */
  model(fn: (request: Record<string, any>, role: string) => MaybePromise<StepResult>): this {
    this.modelFn = fn;
    return this;
  }
  memoryStore(recall: (query: string, k: number) => MaybePromise<string[]>, remember: (lesson: Record<string, unknown>) => MaybePromise<unknown>): this {
    this.store = { recall, remember };
    return this;
  }
  /**
   * Run `fn` at a point of the run. It runs after the project's own hooks, its decision is
   * journaled (a replay gives the same answer without calling it), and a hook that throws is
   * skipped unless `failClosed`.
   */
  hook(event: HookEvent | HookEvent[], fn: HookFn, opts: { tools?: string[]; failClosed?: boolean; id?: string } = {}): this {
    const events = Array.isArray(event) ? event : [event];
    const id = opts.id ?? `${fn.name || "hook"}#${this.hooks.size + 1}`;
    this.hooks.set(id, { events, tools: opts.tools ?? [], failClosed: opts.failClosed ?? false, fn });
    return this;
  }

  spec(task: string): Record<string, unknown> {
    const o = this.o;
    let model: unknown;
    if (this.modelFn) model = { ref: o.model ?? "host", host: true, ...(o.profile ? { profile: o.profile } : {}) };
    else if (o.model) model = o.profile ? { ref: o.model, profile: o.profile } : o.model;
    else throw new HarnessError("give a model ref (model: ...) or register a model function with h.model()");
    const opt = (k: string, v: unknown) => (v === undefined ? {} : { [k]: v });
    return {
      protocol: PROTOCOL,
      harness: this.harness,
      root: o.root ?? ".",
      task,
      model,
      host: { tools: [...this.tools.values()].map((t) => t.decl), checks: [...this.checks].map(([id, c]) => ({ id, hard: c.hard })), providers: [...this.providers.keys()], land: !!this.landFn, hooks: [...this.hooks].map(([id, h]) => ({ id, events: h.events, tools: h.tools, fail_closed: h.failClosed })) },
      ...opt("advisor", o.advisor),
      ...opt("plan", o.plan),
      ...opt("review", o.review),
      ...opt("memory", o.memory ?? (this.store ? "host" : undefined)),
      ...opt("sandbox", o.sandbox),
      ...opt("max_steps", o.maxSteps),
      ...opt("run_id", o.runId),
      ...opt("seed", o.seed),
      ...opt("trace", o.trace),
      ...opt("corpus", o.corpus),
      ...opt("spec_dir", o.specDir),
      ...opt("skills", o.skills),
      ...opt("hooks", o.projectHooks),
      ...opt("agent", o.agent),
      ...opt("project", o.project),
      ...(this.onEvent ? { progress: true } : {}),
    };
  }

  start(task: string): Session {
    return new Session(driverFor(this.spec(task), this.o.transport));
  }

  /** The reply to one effect from the registered handlers. Never throws: a failing handler becomes an error the engine knows how to treat. */
  async answer(effect: Effect): Promise<unknown> {
    try {
      switch (effect.kind) {
        case "tool": {
          const out = await this.tools.get(String(effect["name"]))!.fn((effect["input"] ?? {}) as Record<string, any>);
          return typeof out === "string" || out === null || out === undefined || (typeof out === "object" && !Array.isArray(out)) ? (out ?? null) : JSON.stringify(out);
        }
        case "check":
          return await this.checks.get(String(effect["id"]))!.fn(effect["submission"] as Record<string, any>);
        case "provide":
          return (await this.providers.get(String(effect["name"]))!(String(effect["task"]), Number(effect["budget_tokens"]))) ?? null;
        case "land":
          return (await this.landFn!(effect["submission"] as Record<string, unknown>, effect["support"] as Support, effect["landed"])) ?? null;
        case "model":
          return { result: await this.modelFn!(effect["request"] as Record<string, any>, String(effect["role"])) };
        case "recall":
          return await this.store!.recall(String(effect["query"]), Number(effect["k"]));
        case "remember":
          await this.store!.remember(effect["lesson"] as Record<string, unknown>);
          return null;
        case "event":
          this.onEvent?.(effect["event"] as Record<string, unknown>);
          return null;
        case "hook": {
          const h = this.hooks.get(String(effect["id"]));
          if (!h) return null;
          const r = await h.fn((effect["payload"] ?? {}) as Record<string, any>, effect["event"] as HookEvent);
          return r === undefined ? null : r;
        }
        default:
          return null;
      }
    } catch (e) {
      if (e instanceof ModelError) return e.toReply();
      const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      return effect.kind === "model" ? { error: { kind: "fatal", message } } : { error: message };
    }
  }

  /** Run to the end and return the result. */
  async run(task: string): Promise<RunResult> {
    const s = this.start(task);
    try {
      const gen = s.effects();
      let step = await gen.next();
      while (!step.done) step = await gen.next(await this.answer(step.value));
      return step.value;
    } finally {
      await s.close();
    }
  }
}
