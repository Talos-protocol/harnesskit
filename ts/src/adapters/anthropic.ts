import Anthropic from "@anthropic-ai/sdk";
import type { Message, ModelAdapter, Part, StepRequest, StepResult, Stop } from "../core/types.ts";

/**
 * Anthropic Messages API adapter (design doc 03).
 *
 * - Thinking / redacted-thinking blocks become `opaque` parts and are echoed back
 *   byte-for-byte to the same model (required by preserved thinking); dropped for
 *   any other model.
 * - Server-side refusal fallbacks are on by default (`fallbacks: "default"`); the
 *   model that actually answered is reported in `StepResult.model`.
 * - Forced tool choice is never sent (rejected by current models).
 * - Effort maps to `output_config.effort`; thinking is left adaptive.
 */
export type AnthropicAdapterOptions = {
  client?: Anthropic;
  /** Server-side refusal fallbacks. Default "default"; set null to disable. */
  fallbacks?: "default" | null;
};

const PROVIDER = "anthropic";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** The kernel's cache hint: how many leading characters of `system` stay byte-stable across calls. */
function cachePrefixChars(req: StepRequest): number | undefined {
  const hk = (req.provider_options?.["harnesskit"] ?? undefined) as { cache_prefix_chars?: unknown } | undefined;
  return typeof hk?.cache_prefix_chars === "number" ? hk.cache_prefix_chars : undefined;
}

/**
 * Split `system` at the stable prefix the context engine reports and put a
 * cache breakpoint on it, so tools + pinned rules + skill index are read from
 * cache on every later call. 1h TTL: agent turns often idle past 5 minutes
 * (waiting on tests or a human), which would expire the default cache.
 */
export function systemBlocks(system: string, prefixChars: number | undefined): string | Anthropic.Beta.BetaTextBlockParam[] {
  if (!prefixChars || prefixChars <= 0 || system.length === 0) return system;
  const cut = Math.min(prefixChars, system.length);
  const blocks: Anthropic.Beta.BetaTextBlockParam[] = [{ type: "text", text: system.slice(0, cut), cache_control: { type: "ephemeral", ttl: "1h" } }];
  if (cut < system.length) blocks.push({ type: "text", text: system.slice(cut) });
  return blocks;
}

export class AnthropicAdapter implements ModelAdapter {
  readonly provider = PROVIDER;
  private readonly client: Anthropic;
  private readonly fallbacks: "default" | null;

  constructor(opts: AnthropicAdapterOptions = {}) {
    this.client = opts.client ?? new Anthropic();
    this.fallbacks = opts.fallbacks === undefined ? "default" : opts.fallbacks;
  }

  async step(req: StepRequest): Promise<StepResult> {
    const model = modelId(req.model);
    const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: req.max_output_tokens,
      system: systemBlocks(req.system, cachePrefixChars(req)),
      messages: toAnthropicMessages(req.messages, model),
      ...(req.tools.length > 0 && req.tool_choice !== "none"
        ? {
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.input_schema as Anthropic.Beta.BetaTool.InputSchema,
            })),
          }
        : {}),
      ...(req.reasoning ? { output_config: { effort: req.reasoning.effort } } : {}),
      ...(this.fallbacks ? { betas: [FALLBACK_BETA], fallbacks: this.fallbacks } : {}),
    };

    const res = await this.client.beta.messages.create(params);

    if (res.stop_reason === "refusal") {
      const details = (res as { stop_details?: { category?: string | null; explanation?: string | null } | null }).stop_details;
      return {
        message: { role: "assistant", parts: [] },
        stop: "refusal",
        refusal: { category: details?.category ?? null, explanation: details?.explanation ?? null },
        usage: usageOf(res.usage),
        model: `${PROVIDER}:${res.model}`,
      };
    }

    const parts: Part[] = [];
    for (const block of res.content) {
      switch (block.type) {
        case "text":
          parts.push({ type: "text", text: block.text });
          break;
        case "tool_use":
          parts.push({ type: "tool_call", id: block.id, name: block.name, input: block.input });
          break;
        case "thinking":
        case "redacted_thinking":
        case "compaction":
          parts.push({ type: "opaque", provider: PROVIDER, model: res.model, payload: block });
          break;
        default:
          // e.g. `fallback` switch-point blocks: informational, not conversation content.
          break;
      }
    }
    return {
      message: { role: "assistant", parts },
      stop: mapStop(res.stop_reason),
      usage: usageOf(res.usage),
      model: `${PROVIDER}:${res.model}`,
    };
  }
}

export function modelId(ref: string): string {
  const i = ref.indexOf(":");
  if (i < 0 || ref.slice(0, i) !== PROVIDER) throw new Error(`AnthropicAdapter: not an anthropic model ref: ${ref}`);
  return ref.slice(i + 1);
}

function mapStop(s: string | null): Stop {
  switch (s) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "stop_sequence":
      return "stop_sequence";
    case "pause_turn":
      return "pause";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

function usageOf(u: Anthropic.Beta.BetaUsage): StepResult["usage"] {
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_input_tokens ?? 0,
    cache_write_tokens: u.cache_creation_input_tokens ?? 0,
  };
}

/** Normalized messages → Messages API params. Never reorders or edits parts. */
export function toAnthropicMessages(messages: Message[], model: string): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of messages) {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          if (p.text !== "") content.push({ type: "text", text: p.text });
          break;
        case "tool_call":
          content.push({ type: "tool_use", id: p.id, name: p.name, input: p.input as Record<string, unknown> });
          break;
        case "tool_result":
          content.push({
            type: "tool_result",
            tool_use_id: p.call_id,
            content: p.content.map((c) => ({ type: "text" as const, text: c.text })),
            is_error: p.is_error,
          });
          break;
        case "opaque":
          // Only the model that produced a block may read it back; others drop it.
          if (p.provider === PROVIDER && p.model === model) content.push(p.payload as Anthropic.Beta.BetaContentBlockParam);
          break;
      }
    }
    if (content.length === 0) continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const prev = out.at(-1);
    // Tool results and harness notes are user-role turns; merge consecutive same-role turns.
    if (prev && prev.role === role && Array.isArray(prev.content)) prev.content.push(...content);
    else out.push({ role, content });
  }
  return out;
}
