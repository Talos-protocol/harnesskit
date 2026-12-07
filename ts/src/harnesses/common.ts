import { userMessage, type Effort, type Message, type ModelAdapter, type ModelRef } from "../core/types.ts";
import type { DurableContext } from "../durable/context.ts";
import { runLoop, type Hooks, type LoopResult } from "../runtime/loop.ts";
import type { Redactor } from "../runtime/redact.ts";
import type { Tool } from "../runtime/tool.ts";
import { PhaseFailed } from "../kernel/library/index.ts";

/**
 * Compatibility module. The shared building blocks moved to the kernel
 * library (kernel/library/); this path keeps working for existing imports.
 */
export * from "../kernel/library/index.ts";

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
  /** Tool-output redaction (runtime/redact.ts). Default: the loop's default redactor; `false` disables. */
  redact?: Redactor | false;
};

export type PhaseResult<T> = { output: T; loop: LoopResult };

/** Pre-kernel phase runner (TEMPORARY: removed once every recipe runs on the kernel). */
export async function runPhase<T>(ctx: DurableContext, p: PhaseSpec): Promise<PhaseResult<T>> {
  ctx.emit("phase.started", { phase: p.phase });
  const loop = await runPhaseLoop(ctx, p);
  ctx.emit("phase.finished", { phase: p.phase, outcome: loop.outcome, steps: loop.steps });
  if (loop.outcome !== "submitted" || !loop.submitted) {
    throw new PhaseFailed(p.phase, `ended with ${loop.outcome} without calling ${p.submit.spec.name}`);
  }
  return { output: loop.submitted.input as T, loop };
}

export function runPhaseLoop(ctx: DurableContext, p: PhaseSpec): Promise<LoopResult> {
  const messages = typeof p.input === "string" ? [userMessage(p.input)] : p.input;
  return runLoop(ctx, {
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
    ...(p.redact !== undefined ? { redact: p.redact } : {}),
  });
}

export function withFeedback(loop: LoopResult, feedback: string): Message[] {
  return [...loop.messages, { role: "user", parts: [{ type: "text", text: feedback }] }];
}
