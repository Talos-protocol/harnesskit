import type { ModelAdapter, StepRequest, StepResult } from "../../core/types.ts";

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
