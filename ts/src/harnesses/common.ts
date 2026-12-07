import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { canonicalize } from "../core/jcs.ts";
import type { Effort, Message, ModelAdapter, ModelRef, StepRequest, StepResult } from "../core/types.ts";
import { userMessage } from "../core/types.ts";
import type { DurableContext } from "../durable/context.ts";
import { runLoop, type Hooks, type LoopResult } from "../runtime/loop.ts";
import { toolSpec, type Tool } from "../runtime/tool.ts";

/** Shared building blocks for harnesses (design doc 05 README: shared anatomy). */

/**
 * Normalize a workspace-relative path as the sandbox will resolve it, so guards
 * compare the file that will actually be touched (`src/../test/a.js`, `test//a.js`
 * and `./test/a.js` are all `test/a.js`). A result starting with `../` is outside.
 */
export function workspacePath(p: string): string {
  return posix.normalize(p).replace(/^\.\//, "");
}

export type Profile = "fast" | "standard" | "elite";
export type Mode = "interactive" | "autonomous";

export type Models = { main: ModelRef; worker?: ModelRef; reviewer?: ModelRef };

export class PhaseFailed extends Error {
  readonly phase: string;
  constructor(phase: string, message: string) {
    super(`${phase}: ${message}`);
    this.name = "PhaseFailed";
    this.phase = phase;
  }
}

/** A terminal tool the model calls to hand back a phase's structured output. */
export function submitTool(name: string, description: string, schema: Record<string, unknown>, validate?: (input: any) => string | null): Tool {
  return {
    spec: toolSpec({ name, description, input_schema: { type: "object", additionalProperties: false, ...schema } }),
    terminal: true,
    async run(input) {
      const problem = validate?.(input);
      if (problem) return { content: `Not accepted: ${problem}`, is_error: true };
      return { content: "Accepted." };
    },
  };
}

export type PhaseSpec = {
  phase: string;
  model: ModelRef;
  adapter: ModelAdapter;
  system: string;
  /** First user message, or a full prior conversation to continue. */
  input: string | Message[];
  tools: Tool[];
  submit: Tool;
  maxSteps: number;
  maxOutputTokens?: number;
  effort?: Effort;
  hooks?: Hooks;
};

export type PhaseResult<T> = { output: T; loop: LoopResult };

/**
 * Run one model phase to a structured submission. The phase tag is written
 * into the system prompt so recordings and scripted fixtures can tell phases apart.
 */
export async function runPhase<T>(ctx: DurableContext, p: PhaseSpec): Promise<PhaseResult<T>> {
  ctx.emit("phase.started", { phase: p.phase });
  const messages = typeof p.input === "string" ? [userMessage(p.input)] : p.input;
  const loop = await runLoop(ctx, {
    model: p.model,
    adapter: p.adapter,
    system: `[phase:${p.phase}]\n${p.system}`,
    messages,
    tools: [...p.tools, p.submit],
    budgets: { max_steps: p.maxSteps },
    max_output_tokens: p.maxOutputTokens ?? 16_000,
    phase: p.phase,
    ...(p.effort ? { effort: p.effort } : {}),
    ...(p.hooks ? { hooks: p.hooks } : {}),
  });
  ctx.emit("phase.finished", { phase: p.phase, outcome: loop.outcome, steps: loop.steps });
  if (loop.outcome !== "submitted" || !loop.submitted) {
    throw new PhaseFailed(p.phase, `ended with ${loop.outcome} without calling ${p.submit.spec.name}`);
  }
  return { output: loop.submitted.input as T, loop };
}

/** Continue a phase conversation with harness feedback (e.g. a failed gate). */
export function withFeedback(loop: LoopResult, feedback: string): Message[] {
  return [...loop.messages, { role: "user", parts: [{ type: "text", text: feedback }] }];
}

/**
 * Case file: externalized structured state (08 E8). Every update is a journal
 * event, so the case file can always be rebuilt from the trajectory.
 */
export class CaseFile<T extends Record<string, unknown>> {
  readonly data: T;
  private readonly ctx: DurableContext;
  private readonly path: string;

  constructor(ctx: DurableContext, path: string, initial: T) {
    this.ctx = ctx;
    this.path = path;
    this.data = initial;
  }

  set<K extends keyof T & string>(field: K, value: T[K]): void {
    this.data[field] = value;
    this.ctx.emit("case.updated", { field, value: value as unknown });
    this.flush();
  }

  flush(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(JSON.parse(canonicalize(this.data)), null, 2) + "\n");
  }
}

/**
 * Scripted adapter for multi-phase harness tests: picks the script for the
 * phase named in the system prompt, indexed by assistant turns in that request.
 * Resume-safe, like the conformance adapter.
 */
export class PhaseScriptAdapter implements ModelAdapter {
  readonly provider = "scripted";
  private readonly scripts: Record<string, Array<StepResult | ((req: StepRequest) => StepResult)>>;
  readonly seen: StepRequest[] = [];

  constructor(scripts: Record<string, Array<StepResult | ((req: StepRequest) => StepResult)>>) {
    this.scripts = scripts;
  }

  async step(req: StepRequest): Promise<StepResult> {
    this.seen.push(structuredClone(req));
    const phase = /^\[phase:([\w.-]+)\]/.exec(req.system)?.[1] ?? "main";
    const script = this.scripts[phase];
    if (!script) throw new Error(`PhaseScriptAdapter: no script for phase ${phase}`);
    const n = req.messages.filter((m) => m.role === "assistant").length;
    const entry = script[n];
    if (!entry) throw new Error(`PhaseScriptAdapter: script for ${phase} exhausted at turn ${n}`);
    return structuredClone(typeof entry === "function" ? entry(req) : entry);
  }
}

/** Build scripted model turns tersely in tests and fixtures. */
export const turn = {
  call(id: string, name: string, input: unknown, say?: string): StepResult {
    return {
      message: { role: "assistant", parts: [...(say ? [{ type: "text" as const, text: say }] : []), { type: "tool_call", id, name, input }] },
      stop: "tool_use",
      usage: { input_tokens: 100, output_tokens: 20 },
      model: "scripted:test",
    };
  },
  say(text: string): StepResult {
    return { message: { role: "assistant", parts: [{ type: "text", text }] }, stop: "end_turn", usage: { input_tokens: 100, output_tokens: 20 }, model: "scripted:test" };
  },
};
