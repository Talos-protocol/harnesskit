/**
 * Spec types (harnesskit/0.1). Mirrors spec/*.schema.json.
 * Hand-written for M0; generated from the schemas once codegen lands (design doc 07 §2).
 */

export const SPEC_VERSION = "harnesskit/0.1";

export type ModelRef = string; // "<provider>:<model-id>"

/**
 * Provider-bound data attached to a visible part (doc 14 §7.1). Some providers put
 * their opaque data on the text or tool-call part itself (Gemini thought signatures,
 * the original OpenAI output item, DeepSeek `reasoning_content`). Same echo rule as
 * `OpaquePart`: sent back byte-for-byte only to the same provider and model, ignored
 * by everyone else. Optional and additive, so harnesskit/0.1 data stays valid.
 */
export type OpaqueSidecar = { provider: string; model: string; payload: unknown };
export type TextPart = { type: "text"; text: string; opaque?: OpaqueSidecar };
export type ToolCallPart = { type: "tool_call"; id: string; name: string; input: unknown; opaque?: OpaqueSidecar };
export type ToolResultPart = { type: "tool_result"; call_id: string; content: TextPart[]; is_error: boolean };
/** Provider-bound content (e.g. reasoning blocks). Echoed byte-for-byte; never edited. */
export type OpaquePart = { type: "opaque"; provider: string; model: string; payload: unknown };
export type Part = TextPart | ToolCallPart | ToolResultPart | OpaquePart;

export type Role = "user" | "assistant" | "tool";
export type Message = { role: Role; parts: Part[] };

export type Effect = "pure" | "sandbox" | "idempotent_external" | "external";

export type ToolSpec = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  annotations: { read_only: boolean; destructive: boolean; idempotent: boolean; open_world: boolean; parallel_safe?: boolean };
  permission: "read" | "write" | "dangerous";
  effect?: Effect;
  timeout_ms?: number;
  max_result_chars?: number;
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type StepRequest = {
  model: ModelRef;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  tool_choice?: "auto" | "none";
  /** `clamp`: an effort the endpoint does not accept is lowered to the nearest it does instead of failing (set by effort schedules, not by explicit user choices). */
  reasoning?: { effort: Effort; clamp?: boolean };
  max_output_tokens: number;
  provider_options?: Record<string, unknown>;
};

export type Stop = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause" | "stop_sequence";

/**
 * Token usage for one step. `input_tokens` counts uncached input only: cache reads
 * and cache writes are reported separately, so cost = sum of each count × its rate.
 */
export type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Reasoning / thinking tokens, where the provider reports them. Already counted in `output_tokens`. */
  reasoning_tokens?: number;
  cost_usd?: number;
};

export type StepResult = {
  message: Message;
  stop: Stop;
  refusal?: { category: string | null; explanation: string | null };
  usage: Usage;
  model: ModelRef;
};

export type EventType =
  | "run.started" | "run.finished" | "run.suspended" | "run.resumed"
  | "phase.started" | "phase.finished" | "segment.started" | "step.started"
  | "model.request" | "model.response" | "model.retry" | "model.fallback"
  | "tool.call" | "tool.result"
  | "activity.started" | "activity.completed" | "activity.failed"
  | "approval.requested" | "approval.resolved" | "signal.received"
  | "timer.set" | "timer.fired"
  | "context.applied" | "memory.read" | "memory.write"
  | "checkpoint.saved" | "verify.result"
  | "budget.warning" | "budget.exceeded"
  | "agent.delegated" | "agent.returned"
  | "case.updated" | "error";

export type Event = {
  v: typeof SPEC_VERSION;
  run_id: string;
  seq: number;
  ts: string;
  type: EventType;
  data: Record<string, unknown>;
};

export interface ModelAdapter {
  readonly provider: string;
  step(req: StepRequest): Promise<StepResult>;
}

export const text = (t: string): TextPart => ({ type: "text", text: t });
export const userMessage = (t: string): Message => ({ role: "user", parts: [text(t)] });

export function textOf(message: Message): string {
  return message.parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}
