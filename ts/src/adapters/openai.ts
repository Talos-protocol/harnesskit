import OpenAI from "openai";
import type { Message, ModelAdapter, OpaqueSidecar, Part, StepRequest, StepResult, Stop, ToolSpec, Usage } from "../core/types.ts";

/**
 * OpenAI Responses API adapter (design docs 03, 14 §7.3).
 *
 * - Stateless: `store: false`, the full history is sent every step and
 *   `previous_response_id` is never used, so a journal or cassette replays offline.
 * - Reasoning items come back with `encrypted_content` (`include:
 *   ["reasoning.encrypted_content"]`) and become `opaque` parts tagged with
 *   provider + model. They are echoed byte-for-byte to the same model only.
 * - Each output `message` and `function_call` item rides as an opaque sidecar on
 *   the visible part it produced, so the same model gets the original item back
 *   (ids and the raw `arguments` string included). Any other model gets an item
 *   rebuilt from the visible fields.
 * - Effort maps to `reasoning.effort`; refusals and `incomplete` responses map to
 *   `refusal` / `max_tokens`.
 *
 * Model refs: `openai:<model-id>`.
 */
export type OpenAIAdapterOptions = {
  /** A configured SDK client. Default: `new OpenAI()` (reads OPENAI_API_KEY). */
  client?: OpenAI;
  /** Shortcut for `new OpenAI({ apiKey, baseURL, fetch })` when no client is given. */
  apiKey?: string;
  baseURL?: string;
  fetch?: typeof globalThis.fetch;
  /**
   * The name opaque data is tagged with (doc 14 §7.2: the endpoint that minted it).
   * Default "openai". Use a different name for Azure or a local Responses endpoint.
   */
  provider?: string;
};

const PROVIDER = "openai";
/** Request fields the adapter owns; `provider_options.openai` cannot override them. */
const OWNED = new Set(["model", "input", "instructions", "store", "tools", "stream", "previous_response_id", "conversation"]);

type InputItem = OpenAI.Responses.ResponseInputItem;
type OutputItem = OpenAI.Responses.ResponseOutputItem;

export class OpenAIAdapter implements ModelAdapter {
  readonly provider: string;
  private readonly client: OpenAI;

  constructor(opts: OpenAIAdapterOptions = {}) {
    this.provider = opts.provider ?? PROVIDER;
    this.client =
      opts.client ??
      new OpenAI({
        ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
      });
  }

  async step(req: StepRequest): Promise<StepResult> {
    const model = openaiModelId(req.model);
    const params = toOpenAIRequest(req, model, this.provider);
    const res = await this.client.responses.create(params);
    return fromOpenAIResponse(res, req.model, model, this.provider);
  }
}

/** `openai:<id>` → `<id>`. */
export function openaiModelId(ref: string): string {
  const i = ref.indexOf(":");
  if (i < 0 || i === ref.length - 1) throw new Error(`OpenAIAdapter: not a model ref: ${ref}`);
  return ref.slice(i + 1);
}

/** StepRequest → Responses API params. Pure; exported for tests. */
export function toOpenAIRequest(req: StepRequest, model: string, provider = PROVIDER): OpenAI.Responses.ResponseCreateParamsNonStreaming {
  const extra = providerOptions(req, provider);
  const tools = req.tools.length > 0 ? req.tools.map(functionTool) : undefined;
  return {
    ...extra,
    model,
    instructions: req.system,
    input: toOpenAIInput(req.messages, model, provider),
    store: false,
    include: ["reasoning.encrypted_content"],
    max_output_tokens: req.max_output_tokens,
    ...(tools ? { tools, tool_choice: req.tool_choice === "none" ? "none" : "auto" } : {}),
    ...(req.reasoning ? { reasoning: { ...(isObject(extra["reasoning"]) ? extra["reasoning"] : {}), effort: req.reasoning.effort } } : {}),
  } as OpenAI.Responses.ResponseCreateParamsNonStreaming;
}

function providerOptions(req: StepRequest, provider: string): Record<string, unknown> {
  const raw = req.provider_options?.[provider];
  if (!isObject(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !OWNED.has(k)));
}

function functionTool(t: ToolSpec): OpenAI.Responses.FunctionTool {
  return { type: "function", name: t.name, description: t.description, parameters: t.input_schema, strict: isStrictSchema(t.input_schema) };
}

/**
 * True when a schema already meets OpenAI's strict-mode rules (every object closes
 * `additionalProperties` and requires all of its properties). Strict mode is only
 * requested then; other schemas are sent non-strict rather than rewritten.
 */
export function isStrictSchema(schema: unknown): boolean {
  if (!isObject(schema)) return true;
  const types = Array.isArray(schema["type"]) ? (schema["type"] as unknown[]) : [schema["type"]];
  if (types.includes("object") || isObject(schema["properties"])) {
    if (schema["additionalProperties"] !== false) return false;
    const props = isObject(schema["properties"]) ? Object.keys(schema["properties"]) : [];
    const required = new Set(Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []);
    if (props.some((p) => !required.has(p))) return false;
  }
  const children: unknown[] = [];
  if (isObject(schema["properties"])) children.push(...Object.values(schema["properties"]));
  if (schema["items"] !== undefined) children.push(...(Array.isArray(schema["items"]) ? schema["items"] : [schema["items"]]));
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(schema[k])) children.push(...(schema[k] as unknown[]));
  if (isObject(schema["$defs"])) children.push(...Object.values(schema["$defs"]));
  return children.every(isStrictSchema);
}

/** Normalized history → Responses input items, in order. Never reorders or edits parts. */
export function toOpenAIInput(messages: Message[], model: string, provider = PROVIDER): InputItem[] {
  const out: InputItem[] = [];
  const mine = (s: OpaqueSidecar | undefined): boolean => s !== undefined && s.provider === provider && s.model === model;
  for (const m of messages) {
    const userText: OpenAI.Responses.ResponseInputText[] = [];
    const flushUser = () => {
      if (userText.length) out.push({ role: "user", content: userText.splice(0) });
    };
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          if (m.role === "assistant") {
            if (mine(p.opaque)) out.push(p.opaque!.payload as InputItem);
            else if (p.text !== "") out.push({ role: "assistant", content: p.text });
          } else if (p.text !== "") userText.push({ type: "input_text", text: p.text });
          break;
        case "tool_call":
          if (mine(p.opaque)) out.push(p.opaque!.payload as InputItem);
          else out.push({ type: "function_call", call_id: p.id, name: p.name, arguments: typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {}) });
          break;
        case "tool_result":
          flushUser();
          out.push({ type: "function_call_output", call_id: p.call_id, output: p.content.map((c) => c.text).join("") });
          break;
        case "opaque":
          // Reasoning items: only the model that produced them reads them back.
          if (p.provider === provider && p.model === model) out.push(p.payload as InputItem);
          break;
      }
    }
    flushUser();
  }
  return out;
}

/** Responses API result → StepResult. Exported for tests. */
export function fromOpenAIResponse(res: OpenAI.Responses.Response, ref: string, model: string, provider = PROVIDER): StepResult {
  if (res.status === "failed") throw new Error(`OpenAI response failed: ${res.error?.code ?? "error"}: ${res.error?.message ?? "no message"}`);
  const usage = usageOf(res.usage);
  const tag = (payload: unknown): OpaqueSidecar => ({ provider, model, payload });

  const parts: Part[] = [];
  let refusal: string | null = null;
  for (const item of res.output as OutputItem[]) {
    switch (item.type) {
      case "reasoning":
        parts.push({ type: "opaque", provider, model, payload: item });
        break;
      case "message": {
        const refusals = item.content.filter((c): c is OpenAI.Responses.ResponseOutputRefusal => c.type === "refusal");
        if (refusals.length) refusal = refusals.map((r) => r.refusal).join("\n");
        const text = item.content.flatMap((c) => (c.type === "output_text" ? [c.text] : [])).join("");
        // One message item → one text part carrying the original item.
        if (!refusals.length) parts.push({ type: "text", text, opaque: tag(item) });
        break;
      }
      case "function_call": {
        if (item.status === "incomplete") break; // cut off mid-arguments; never executed
        parts.push({ type: "tool_call", id: item.call_id, name: item.name, input: parseArguments(item.arguments), opaque: tag(item) });
        break;
      }
      default:
        // Server-side tool items (web search, …) are provider-hosted and not portable (03 §3).
        parts.push({ type: "opaque", provider, model, payload: item });
        break;
    }
  }

  const reason = res.incomplete_details?.reason ?? null;
  if (refusal !== null || reason === "content_filter") {
    return {
      message: { role: "assistant", parts: [] },
      stop: "refusal",
      refusal: { category: refusal !== null ? null : "content_filter", explanation: refusal },
      usage,
      model: ref,
    };
  }
  const hasCalls = parts.some((p) => p.type === "tool_call");
  let stop: Stop = "end_turn";
  if (hasCalls) stop = "tool_use";
  else if (res.status === "incomplete" && reason === "max_output_tokens") stop = "max_tokens";
  return { message: { role: "assistant", parts }, stop, usage, model: ref };
}

/**
 * JSON arguments → input. Malformed JSON is kept as the raw string (never
 * string-matched): the runtime then rejects it as invalid input and the model sees
 * an `is_error` tool result instead of the run crashing.
 */
export function parseArguments(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function usageOf(u: OpenAI.Responses.ResponseUsage | undefined): Usage {
  if (!u) return { input_tokens: 0, output_tokens: 0 };
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const written = u.input_tokens_details?.cache_write_tokens ?? 0;
  // OpenAI counts cache reads and writes inside input_tokens; ours are uncached only.
  return {
    input_tokens: Math.max(0, u.input_tokens - cached - written),
    output_tokens: u.output_tokens,
    cache_read_tokens: cached,
    cache_write_tokens: written,
    reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
