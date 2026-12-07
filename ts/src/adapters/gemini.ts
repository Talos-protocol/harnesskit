import { createHash } from "node:crypto";
import { GoogleGenAI, type Content, type GenerateContentParameters, type GenerateContentResponse, type Part as GeminiPart } from "@google/genai";
import type { Effort, Message, ModelAdapter, OpaqueSidecar, Part, StepRequest, StepResult, Stop, Usage } from "../core/types.ts";

/**
 * Google Gemini adapter over `generateContent` (design docs 03, 14 §7.5).
 *
 * Why generateContent and not the Interactions API: see 03 §4 "Gemini adapter
 * notes". In short, full history is its native request shape, and its finish
 * reasons, block reasons and thought-signature rules are documented exactly; the
 * Interactions docs do not yet say how truncation or safety blocks are reported.
 *
 * - Thought signatures ride on the part they arrived on (the first `functionCall`
 *   of a step, or the last text part). The original part is kept as an opaque
 *   sidecar and sent back byte-for-byte to the same model; any other model gets
 *   the part rebuilt without it (doc 14 §7.1).
 * - Parallel calls: one model turn holds every `functionCall`, the next user turn
 *   every `functionResponse` (all calls first, then all responses; the API
 *   rejects interleaving).
 * - Effort → `thinkingConfig.thinkingLevel` (LOW…XHIGH). Gemini has no `max`
 *   level, so `max` is rejected as unsupported rather than silently downgraded.
 * - Safety / prohibited-content / recitation finish reasons and prompt blocks map
 *   to `refusal`.
 *
 * Model refs: `gemini:<model-id>` (alias `google:<model-id>`). Opaque data is
 * tagged provider "gemini" (AI Studio). Vertex would use its own provider name.
 */
export type GeminiClient = { models: { generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse> } };

export type GeminiAdapterOptions = {
  /** A configured client (or any object with `models.generateContent`, for tests). */
  client?: GeminiClient;
  /** Default: GEMINI_API_KEY, then GOOGLE_API_KEY. */
  apiKey?: string;
  /** Tag for opaque data. Default "gemini". */
  provider?: string;
};

const PROVIDER = "gemini";
/** Prefix of call ids the adapter made up because the API returned none. Never sent back as ids. */
const SYNTH = "hkg_";
const LEVEL: Record<Exclude<Effort, "max">, string> = { low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" };
const REFUSAL_REASONS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "MODEL_ARMOR", "LANGUAGE"]);
/** Config fields the adapter owns; `provider_options.gemini` cannot override them. */
const OWNED = new Set(["systemInstruction", "tools", "toolConfig", "maxOutputTokens", "thinkingConfig"]);

export class GeminiAdapter implements ModelAdapter {
  readonly provider: string;
  private readonly client: GeminiClient;

  constructor(opts: GeminiAdapterOptions = {}) {
    this.provider = opts.provider ?? PROVIDER;
    if (opts.client) this.client = opts.client;
    else {
      const apiKey = opts.apiKey ?? process.env["GEMINI_API_KEY"] ?? process.env["GOOGLE_API_KEY"];
      this.client = new GoogleGenAI(apiKey ? { apiKey } : {});
    }
  }

  async step(req: StepRequest): Promise<StepResult> {
    const model = geminiModelId(req.model);
    const res = await this.client.models.generateContent(toGeminiRequest(req, model, this.provider));
    return fromGeminiResponse(res, req, model, this.provider);
  }
}

export function geminiModelId(ref: string): string {
  const i = ref.indexOf(":");
  if (i < 0 || i === ref.length - 1) throw new Error(`GeminiAdapter: not a model ref: ${ref}`);
  return ref.slice(i + 1);
}

export function unsupported(message: string): Error {
  return Object.assign(new Error(message), { code: "unsupported_capability" });
}

/** StepRequest → generateContent params. Pure; exported for tests. */
export function toGeminiRequest(req: StepRequest, model: string, provider = PROVIDER): GenerateContentParameters {
  if (req.reasoning?.effort === "max") {
    throw unsupported(`Gemini has no "max" reasoning level (highest is xhigh, and only on some models); request effort "xhigh" for ${model}`);
  }
  const extra = isObject(req.provider_options?.[provider]) ? (req.provider_options![provider] as Record<string, unknown>) : {};
  const config: Record<string, unknown> = Object.fromEntries(Object.entries(extra).filter(([k]) => !OWNED.has(k)));
  config["systemInstruction"] = req.system;
  config["maxOutputTokens"] = req.max_output_tokens;
  if (req.tools.length > 0) {
    config["tools"] = [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }];
    config["toolConfig"] = { functionCallingConfig: { mode: req.tool_choice === "none" ? "NONE" : "AUTO" } };
  }
  if (req.reasoning) config["thinkingConfig"] = { thinkingLevel: LEVEL[req.reasoning.effort as Exclude<Effort, "max">] };
  return { model, contents: toGeminiContents(req.messages, model, provider), config } as GenerateContentParameters;
}

/** Normalized history → `contents`. Never reorders parts; merges consecutive same-role turns. */
export function toGeminiContents(messages: Message[], model: string, provider = PROVIDER): Content[] {
  const out: Content[] = [];
  const mine = (s: OpaqueSidecar | undefined): boolean => s !== undefined && s.provider === provider && s.model === model;
  const callNames = new Map<string, string>();
  for (const m of messages) for (const p of m.parts) if (p.type === "tool_call") callNames.set(p.id, p.name);

  for (const m of messages) {
    const parts: GeminiPart[] = [];
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          if (mine(p.opaque)) parts.push(p.opaque!.payload as GeminiPart);
          else if (p.text !== "") parts.push({ text: p.text });
          break;
        case "tool_call":
          if (mine(p.opaque)) parts.push(p.opaque!.payload as GeminiPart);
          else parts.push({ functionCall: { ...(p.id.startsWith(SYNTH) ? {} : { id: p.id }), name: p.name, args: isObject(p.input) ? p.input : { input: p.input } } });
          break;
        case "tool_result": {
          const text = p.content.map((c) => c.text).join("");
          parts.push({
            functionResponse: {
              ...(p.call_id.startsWith(SYNTH) ? {} : { id: p.call_id }),
              name: callNames.get(p.call_id) ?? "unknown",
              response: p.is_error ? { error: text } : { output: text },
            },
          });
          break;
        }
        case "opaque":
          if (p.provider === provider && p.model === model) parts.push(p.payload as GeminiPart);
          break;
      }
    }
    if (parts.length === 0) continue;
    const role = m.role === "assistant" ? "model" : "user";
    const prev = out.at(-1);
    if (prev && prev.role === role) prev.parts!.push(...parts);
    else out.push({ role, parts });
  }
  return out;
}

/** generateContent response → StepResult. Exported for tests. */
export function fromGeminiResponse(res: GenerateContentResponse, req: StepRequest, model: string, provider = PROVIDER): StepResult {
  const usage = usageOf(res);
  const block = res.promptFeedback?.blockReason;
  if (block) {
    return { message: { role: "assistant", parts: [] }, stop: "refusal", refusal: { category: String(block).toLowerCase(), explanation: res.promptFeedback?.blockReasonMessage ?? null }, usage, model: req.model };
  }
  const cand = res.candidates?.[0];
  const finish = cand?.finishReason ? String(cand.finishReason) : null;
  if (finish && REFUSAL_REASONS.has(finish)) {
    return { message: { role: "assistant", parts: [] }, stop: "refusal", refusal: { category: finish.toLowerCase(), explanation: cand?.finishMessage ?? null }, usage, model: req.model };
  }

  const tag = (payload: unknown): OpaqueSidecar => ({ provider, model, payload });
  const parts: Part[] = [];
  (cand?.content?.parts ?? []).forEach((gp, i) => {
    if (gp.thought) {
      // Thought summaries (only when includeThoughts is set): provider-bound content.
      parts.push({ type: "opaque", provider, model, payload: gp });
    } else if (gp.functionCall) {
      const fc = gp.functionCall;
      const id = fc.id ?? syntheticId(req, i, gp);
      parts.push({ type: "tool_call", id, name: fc.name ?? "", input: fc.args ?? {}, opaque: tag(gp) });
    } else if (typeof gp.text === "string") {
      parts.push(gp.thoughtSignature ? { type: "text", text: gp.text, opaque: tag(gp) } : { type: "text", text: gp.text });
    } else {
      // Code execution, inline data, …: not portable; kept for the same model only.
      parts.push({ type: "opaque", provider, model, payload: gp });
    }
  });

  let stop: Stop = "end_turn";
  if (parts.some((p) => p.type === "tool_call")) stop = "tool_use";
  else if (finish === "MAX_TOKENS" || finish === "CONTINUATION") stop = "max_tokens";
  return { message: { role: "assistant", parts }, stop, usage, model: req.model };
}

/**
 * The Gemini API may omit function-call ids. Ours must be unique within a
 * conversation and identical on replay, so they derive from the history length,
 * the part's position and its content.
 */
function syntheticId(req: StepRequest, index: number, part: GeminiPart): string {
  const h = createHash("sha256").update(`${req.messages.length}\u0000${index}\u0000${JSON.stringify(part)}`).digest("hex");
  return `${SYNTH}${h.slice(0, 16)}`;
}

function usageOf(res: GenerateContentResponse): Usage {
  const u = res.usageMetadata;
  if (!u) return { input_tokens: 0, output_tokens: 0 };
  const cached = u.cachedContentTokenCount ?? 0;
  const thoughts = u.thoughtsTokenCount ?? 0;
  return {
    // promptTokenCount includes cached tokens; ours are uncached only.
    input_tokens: Math.max(0, (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0) - cached),
    // Thinking is billed as output; candidatesTokenCount excludes it.
    output_tokens: (u.candidatesTokenCount ?? 0) + thoughts,
    cache_read_tokens: cached,
    cache_write_tokens: 0,
    reasoning_tokens: thoughts,
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
