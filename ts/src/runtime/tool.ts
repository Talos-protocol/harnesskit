import type { Effect, ToolSpec } from "../core/types.ts";

export type ToolOutput = { content: string; is_error?: boolean };

export type ToolContext = {
  /** Idempotency key for this execution: `<run_id>:<activity index>`. */
  key: string;
  signal?: AbortSignal;
};

export interface Tool<I = any> {
  spec: ToolSpec;
  /** Terminal tools end the loop when called successfully (structured submissions). */
  terminal?: boolean;
  run(input: I, ctx: ToolContext): Promise<ToolOutput>;
  /** For `external` effects: return the prior output if the effect already happened. */
  reconcile?(key: string): Promise<ToolOutput | undefined>;
}

export const DEFAULT_MAX_RESULT_CHARS = 20_000;

export function effectOf(spec: ToolSpec): Effect {
  if (spec.effect) return spec.effect;
  if (spec.annotations.read_only) return "pure";
  if (spec.annotations.open_world) return spec.annotations.idempotent ? "idempotent_external" : "external";
  return "sandbox";
}

/** Truncate by Unicode code points so every language truncates identically. */
export function truncateCodePoints(s: string, max: number): string {
  const cps = Array.from(s);
  if (cps.length <= max) return s;
  return `${cps.slice(0, max).join("")}\n[truncated: ${cps.length - max} more characters]`;
}

type SpecInit = Omit<ToolSpec, "annotations" | "permission"> &
  Partial<Pick<ToolSpec, "permission">> & { annotations?: Partial<ToolSpec["annotations"]> };

/** Convenience for defining tool specs with safe defaults (read-only, local). */
export function toolSpec(init: SpecInit): ToolSpec {
  const annotations = {
    read_only: true,
    destructive: false,
    idempotent: true,
    open_world: false,
    ...init.annotations,
  };
  return {
    ...init,
    annotations,
    permission: init.permission ?? (annotations.read_only ? "read" : "write"),
  };
}
