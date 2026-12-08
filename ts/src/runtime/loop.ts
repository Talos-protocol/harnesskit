import { hash } from "../core/jcs.ts";
import type { Effort, Message, ModelAdapter, ModelRef, Part, StepRequest, StepResult, ToolCallPart, ToolResultPart, Usage } from "../core/types.ts";
import { Crash, type DurableContext } from "../durable/context.ts";
import { createRedactor, identityRedactor, type Redactor } from "./redact.ts";
import { DEFAULT_MAX_RESULT_CHARS, effectOf, truncateCodePoints, type Tool, type ToolOutput } from "./tool.ts";

/**
 * The runtime loop (design doc 02 §1). Deterministic given the journal:
 * every model call and tool execution is a durable activity.
 *
 * Conformance-critical: Python and Rust implement this function so that the
 * emitted event sequence is identical byte-for-byte after canonicalization.
 */

export type BeforeToolDecision = { deny?: string };
export type Hooks = {
  beforeTool?: (call: ToolCallPart) => BeforeToolDecision | Promise<BeforeToolDecision>;
};

export type Budgets = { max_steps: number; max_tokens?: number };

/** What a context hook returns for one model call (see `LoopConfig.context`). */
export type CompiledStep = {
  system: string;
  /** The messages to send on this step. */
  messages: Message[];
  /** True when `messages` replaces the history (compaction): the loop adopts it and continues from it. */
  compacted?: boolean;
  /** `system.slice(0, prefixLength)` is byte-stable across calls: a prompt-cache hint passed to adapters. */
  prefixLength?: number;
};

export type LoopConfig = {
  model: ModelRef;
  adapter: ModelAdapter;
  system: string;
  messages: Message[];
  /**
   * The tools offered to the model. A function is called before every step with
   * the history so far, so the set can change during the loop (e.g. tools loaded
   * by `tool_search`). It must be deterministic given the history: on replay the
   * same history must yield the same tools.
   */
  tools: Tool[] | ((messages: readonly Message[]) => Tool[]);
  budgets: Budgets;
  max_output_tokens: number;
  effort?: Effort;
  hooks?: Hooks;
  /** Phase label written into step events, so trajectories show where a step ran. */
  phase?: string;
  /**
   * Secret redaction for tool output, applied inside the tool's activity so the
   * model, the journal and any replay all see the same redacted text.
   * Default: `createRedactor()` over the host environment. `false` disables it.
   */
  redact?: Redactor | false;
  /**
   * Compile each model call's system prompt and messages from the history (a
   * context engine). Runs after `step.started`, before `model.request`; any
   * side effect in it (a summarizer model call) must be a durable activity.
   * Default: `system` and the history unchanged.
   */
  context?: (messages: Message[]) => Promise<CompiledStep>;
  /** Model-neutral assists. All are deterministic given the history, so replay sends the same requests. Default: none. */
  assist?: LoopAssist | undefined;
};

export type LoopAssist = {
  /**
   * Doom-loop detection: the Nth identical consecutive call (same tool, same
   * arguments) is not run; the model gets an error telling it to change approach.
   */
  doomLoop?: number;
  /** When `at` or fewer steps remain, the tool results say so and name the tool that finishes the phase. */
  budgetWarning?: { at: number; submit?: string };
  /**
   * Reasoning effort per step: `plan` on the first step and on the step after a
   * failed tool call or feedback (where thinking pays), `routine` elsewhere.
   */
  effort?: { plan: Effort; routine: Effort };
  /**
   * A decision point after each step whose tool calls ran without a submission
   * (kernel/decisions.ts). A nudge is appended to the step's last tool result,
   * at the end of the context, so the cached prefix is untouched. The caller
   * journals the decision.
   */
  step?: (o: StepObservation) => Promise<StepDecision | undefined>;
};

/** After a model step whose tool calls ran, when the phase has not been submitted (the `step` decision point, kernel/decisions.ts). */
export type StepObservation = {
  phase: string;
  /** 1-based number of the step that just finished. */
  step: number;
  maxSteps: number;
  /** Tool calls so far in this loop, by name. */
  calls: Record<string, number>;
  /** Failed tool calls so far in this loop. */
  errors: number;
};
export type StepDecision = { action: "continue" } | { action: "nudge"; text: string };

export type LoopOutcome = "end_turn" | "submitted" | "budget_exhausted" | "refusal" | "max_tokens";

export type LoopResult = {
  outcome: LoopOutcome;
  messages: Message[];
  submitted?: { name: string; input: unknown };
  /** Messages this loop added (model turns and tool results), in order. Unlike `messages`, never compacted. */
  appended: Message[];
  final_text: string;
  steps: number;
  usage: Usage;
};

/**
 * Tool calls in `messages` that have no result yet: calls in the last assistant
 * message whose ids no later `tool_result` answers.
 */
export function pendingToolCalls(messages: Message[]): ToolCallPart[] {
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      last = i;
      break;
    }
  }
  if (last < 0) return [];
  const answered = new Set(messages.slice(last + 1).flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [p.call_id] : []))));
  return messages[last]!.parts.filter((p): p is ToolCallPart => p.type === "tool_call" && !answered.has(p.id));
}

/**
 * The model-switch rule (doc 14 §7): a loop, and so a model choice, may only start
 * at a turn boundary. Opaque reasoning is echoed to the model that wrote it and
 * dropped for any other, and some providers reject a turn whose pending calls lost
 * their signatures (Gemini returns 400; DeepSeek needs `reasoning_content` inside a
 * tool loop). So history handed to a loop must not end with unanswered tool calls;
 * a caller that wants another model there starts a new segment instead.
 */
export class PendingToolCallsError extends Error {
  readonly calls: string[];
  constructor(model: string, calls: ToolCallPart[]) {
    super(
      `cannot start a loop on ${model}: history ends with ${calls.length} unanswered tool call(s) (${calls.map((c) => c.id).join(", ")}). ` +
        "A model may only change at a turn boundary; answer the calls first or start a new segment.",
    );
    this.name = "PendingToolCallsError";
    this.calls = calls.map((c) => c.id);
  }
}

/**
 * The assists the adaptive strategies turn on: stop at the third identical call,
 * warn with three steps left, think hard when planning and after a failure
 * (LangChain's Terminal-Bench harness work found reasoning pays mostly there).
 */
export const ADAPTIVE_ASSIST: LoopAssist = { doomLoop: 3, budgetWarning: { at: 3 }, effort: { plan: "high", routine: "medium" } };

export async function runLoop(ctx: DurableContext, cfg: LoopConfig): Promise<LoopResult> {
  const pending = pendingToolCalls(cfg.messages);
  if (pending.length > 0) throw new PendingToolCallsError(cfg.model, pending);
  let messages: Message[] = [...cfg.messages];
  const appended: Message[] = [];
  const staticTools = cfg.tools;
  const offered = typeof staticTools === "function" ? staticTools : () => staticTools;
  const usage: Usage = { input_tokens: 0, output_tokens: 0 };
  const phase = cfg.phase ?? "main";
  const redact = cfg.redact === false ? identityRedactor : (cfg.redact ?? createRedactor());
  let finalText = "";
  const assist = cfg.assist ?? {};
  let lastPrint = "";
  let repeats = 0;
  const callCounts: Record<string, number> = {};
  let errorCount = 0;
  // The first step plans; so does a step that follows feedback (a loop continued after a gate) or a failure.
  let think = true;

  for (let step = 0; step < cfg.budgets.max_steps; step++) {
    ctx.emit("step.started", { phase, step });
    const current = offered(messages);
    const tools = new Map(current.map((t) => [t.spec.name, t]));
    if (tools.size !== current.length) {
      const dup = current.map((t) => t.spec.name).filter((n, i, a) => a.indexOf(n) !== i);
      throw new Error(`tools declared more than once: ${[...new Set(dup)].join(", ")} (providers reject duplicate function declarations)`);
    }
    const specs = current.map((t) => t.spec).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let system = cfg.system;
    let sent = messages;
    let prefixLength: number | undefined;
    if (cfg.context) {
      const c = await cfg.context(messages);
      system = c.system;
      sent = c.messages;
      prefixLength = c.prefixLength;
      if (c.compacted) messages = [...c.messages];
    }
    const req: StepRequest = {
      model: cfg.model,
      system,
      messages: sent,
      tools: specs,
      tool_choice: "auto",
      max_output_tokens: cfg.max_output_tokens,
      ...(assist.effort ? { reasoning: { effort: think ? assist.effort.plan : assist.effort.routine, clamp: true } } : cfg.effort ? { reasoning: { effort: cfg.effort } } : {}),
      // Prompt-cache hint, keyed so no provider adapter forwards it. TODO(adapters): mark this system prefix cacheable.
      ...(prefixLength ? { provider_options: { harnesskit: { cache_prefix_chars: prefixLength } } } : {}),
    };
    const requestHash = hash(req);
    ctx.emit("model.request", { phase, step, request_hash: requestHash });
    const result = await ctx.activity<StepResult>("model.call", req, () => cfg.adapter.step(req), { effect: "pure" });
    ctx.emit("model.response", { phase, step, stop: result.stop, usage: result.usage, parts: result.message.parts, model: result.model });

    usage.input_tokens += result.usage.input_tokens;
    usage.output_tokens += result.usage.output_tokens;
    messages.push(result.message);
    appended.push(result.message);
    finalText = result.message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

    if (result.stop === "refusal") return done("refusal", step + 1);
    const calls = result.message.parts.filter((p): p is ToolCallPart => p.type === "tool_call");
    if (calls.length === 0) {
      if (result.stop === "max_tokens") return done("max_tokens", step + 1);
      return done("end_turn", step + 1);
    }

    const resultParts: Part[] = [];
    let submitted: { name: string; input: unknown } | undefined;
    think = false;
    for (const call of calls) {
      const print = assist.doomLoop ? hash({ name: call.name, input: call.input }) : "";
      repeats = print && print === lastPrint ? repeats + 1 : 1;
      lastPrint = print;
      let content: string;
      let isError: boolean;
      if (assist.doomLoop && repeats >= assist.doomLoop) {
        ctx.emit("tool.call", { phase, step, call_id: call.id, name: call.name, input: call.input });
        ctx.emit("budget.warning", { phase, kind: "repeated_call", name: call.name, repeats });
        content = `Not run: you have made the same call ${repeats} times in a row (${call.name} with identical arguments) and it returned the same result. Repeating it will not help. Do something different: read another file, change the arguments, or finish with what you have.`;
        isError = true;
        ctx.emit("tool.result", { phase, step, call_id: call.id, content, is_error: true });
      } else {
        ({ content, is_error: isError } = await runToolCall(ctx, tools, call, { phase, step, hooks: cfg.hooks, redact }));
      }
      if (isError) think = true;
      callCounts[call.name] = (callCounts[call.name] ?? 0) + 1;
      if (isError) errorCount++;
      const part: ToolResultPart = { type: "tool_result", call_id: call.id, content: [{ type: "text", text: content }], is_error: isError };
      resultParts.push(part);
      if (!isError && tools.get(call.name)?.terminal && !submitted) submitted = { name: call.name, input: call.input };
    }
    const left = cfg.budgets.max_steps - (step + 1);
    if (assist.budgetWarning && !submitted && left > 0 && left <= assist.budgetWarning.at) {
      const last = resultParts.at(-1) as ToolResultPart;
      const note = `[harness] ${left} step${left === 1 ? "" : "s"} left in this phase.${assist.budgetWarning.submit ? ` Wrap up and call ${assist.budgetWarning.submit} before they run out.` : " Wrap up now."}`;
      last.content = [...last.content, { type: "text", text: note }];
      if (left === assist.budgetWarning.at) ctx.emit("budget.warning", { phase, kind: "steps", left });
    }
    if (assist.step && !submitted) {
      const d = await assist.step({ phase, step: step + 1, maxSteps: cfg.budgets.max_steps, calls: { ...callCounts }, errors: errorCount });
      if (d?.action === "nudge") {
        const last = resultParts.at(-1) as ToolResultPart;
        last.content = [...last.content, { type: "text", text: d.text }];
      }
    }
    const toolMessage: Message = { role: "tool", parts: resultParts };
    messages.push(toolMessage);
    appended.push(toolMessage);

    if (submitted) return { ...done("submitted", step + 1), submitted };
    if (cfg.budgets.max_tokens !== undefined && usage.input_tokens + usage.output_tokens > cfg.budgets.max_tokens) {
      ctx.emit("budget.exceeded", { phase, kind: "tokens", used: usage.input_tokens + usage.output_tokens, limit: cfg.budgets.max_tokens });
      return done("budget_exhausted", step + 1);
    }
  }
  ctx.emit("budget.exceeded", { phase, kind: "steps", used: cfg.budgets.max_steps, limit: cfg.budgets.max_steps });
  return done("budget_exhausted", cfg.budgets.max_steps);

  function done(outcome: LoopOutcome, steps: number): LoopResult {
    return { outcome, messages, appended, final_text: finalText, steps, usage: { ...usage } };
  }
}

/**
 * One tool call as the loop journals it: `tool.call`, then guard, input check
 * and the tool's activity (redacted inside it), then truncation and
 * `tool.result`. Exported so a harness session driven by an external agent
 * (kernel/session.ts) executes tools exactly as the loop does; `step` is
 * omitted from the events when there is no model step.
 */
export async function runToolCall(
  ctx: DurableContext,
  tools: Map<string, Tool>,
  call: ToolCallPart,
  opts: { phase: string; step?: number; hooks?: Hooks | undefined; redact: Redactor },
): Promise<{ content: string; is_error: boolean }> {
  const where = opts.step === undefined ? { phase: opts.phase } : { phase: opts.phase, step: opts.step };
  ctx.emit("tool.call", { ...where, call_id: call.id, name: call.name, input: call.input });
  const out = await executeTool(ctx, tools.get(call.name), call, opts.hooks, opts.redact);
  const max = tools.get(call.name)?.spec.max_result_chars ?? DEFAULT_MAX_RESULT_CHARS;
  const content = truncateCodePoints(out.content, max);
  const isError = out.is_error === true;
  ctx.emit("tool.result", { ...where, call_id: call.id, is_error: isError, content });
  return { content, is_error: isError };
}

async function executeTool(ctx: DurableContext, tool: Tool | undefined, call: ToolCallPart, hooks: Hooks | undefined, redact: Redactor): Promise<ToolOutput> {
  if (!tool) return { content: `Unknown tool: ${call.name}`, is_error: true };
  const decision = hooks?.beforeTool ? await hooks.beforeTool(call) : {};
  if (decision.deny !== undefined) return { content: `Denied: ${decision.deny}`, is_error: true };
  const missing = requiredMissing(tool.spec.input_schema, call.input);
  if (missing.length > 0) return { content: `Invalid input: missing required field(s): ${missing.join(", ")}`, is_error: true };

  return ctx.activity<ToolOutput>(
    `tool:${call.name}`,
    call.input,
    async (key) => {
      // Redact inside the activity: the journaled result is already clean, and replay returns it verbatim.
      try {
        const out = await tool.run(call.input, { key });
        return { content: redact(out.content), is_error: out.is_error === true };
      } catch (err) {
        if (err instanceof Crash) throw err; // process death is not a tool error
        // Tool errors go back to the model as actionable results, not exceptions (02 §4).
        return { content: redact(`Error: ${err instanceof Error ? err.message : String(err)}`), is_error: true };
      }
    },
    {
      effect: effectOf(tool.spec),
      ...(tool.reconcile
        ? {
            reconcile: async (k: string) => {
              const o = await tool.reconcile!(k);
              return o && { content: redact(o.content), is_error: o.is_error === true };
            },
          }
        : {}),
    },
  );
}

function requiredMissing(schema: Record<string, unknown>, input: unknown): string[] {
  const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
  if (typeof input !== "object" || input === null) return required;
  return required.filter((k) => !(k in (input as Record<string, unknown>)));
}
