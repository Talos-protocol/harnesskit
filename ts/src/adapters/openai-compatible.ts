import { readFileSync } from "node:fs";
import type { Effort, Message, ModelAdapter, OpaqueSidecar, Part, StepRequest, StepResult, Stop, Usage } from "../core/types.ts";

/**
 * OpenAI-compatible Chat Completions adapter (design docs 03, 14 §7.4): OpenRouter,
 * Ollama, vLLM, LM Studio, Groq, Together, DeepSeek and anything else that speaks
 * `POST {baseURL}/chat/completions`. Raw `fetch`, no SDK.
 *
 * Model refs: `openai-compatible:<profile>/<model>`, e.g.
 * `openai-compatible:ollama/llama3.1:8b` or `openai-compatible:openrouter/openai/gpt-6.2-sol`.
 * The model id is everything after the first "/", so it may itself contain "/" and ":".
 *
 * Each profile records what the endpoint can do. The adapter degrades honestly:
 * - no tool calling → the first step that offers tools throws before any request;
 * - no parallel calls → `parallel_tool_calls: false` is sent;
 * - no usage on streams → it does not stream (usage stays real);
 * - a reasoning field (`reasoning_content`, `reasoning_details`, `reasoning`) is
 *   captured as an opaque sidecar on the first part of the assistant message, and
 *   echoed only when the profile says the endpoint needs it, and only to the same
 *   profile and model.
 */
export type ReasoningField = "reasoning_content" | "reasoning_details" | "reasoning";

export type CompatProfile = {
  /** Base URL including the version path, e.g. "http://localhost:11434/v1". */
  baseURL: string;
  /**
   * Env var holding the base URL, for endpoints whose URL is issued with the key
   * (the Kaggle model proxy). Required when set; wins over `baseURL`.
   */
  baseURLEnv?: string;
  /** Appended to the `baseURLEnv` value after stripping any of `baseURLStrip` from its end. */
  baseURLSuffix?: string;
  baseURLStrip?: string[];
  /**
   * Env var naming a JSON file `{baseUri, token}` re-read on every request, for
   * short-lived keys renewed while a run is going (the Kaggle model proxy issues
   * 2-hour keys). When the file is named, it wins over `baseURLEnv` and `apiKeyEnv`.
   */
  credentialsFileEnv?: string;
  /** Env var holding the API key. null: the endpoint takes no key. */
  apiKeyEnv: string | null;
  /** True when a missing key is fine (e.g. a local vLLM started without --api-key). */
  apiKeyOptional?: boolean;
  /** The endpoint (and the models you run on it) can call tools. */
  tools: boolean;
  /** Several tool calls per step. When false, `parallel_tool_calls: false` is sent. */
  parallelToolCalls: boolean;
  /** Streams carry a final usage chunk with `stream_options.include_usage`. */
  streamingUsage: boolean;
  /** Stream responses (only honoured when `streamingUsage` is true). Default false. */
  stream?: boolean;
  /** Where the endpoint returns reasoning, if anywhere. */
  reasoningField: ReasoningField | null;
  /** Send captured reasoning back on later assistant turns (same profile and model only). */
  reasoningEcho: boolean;
  /** Effort values the endpoint accepts as `reasoning_effort`; null: never sent. */
  effortLevels: Effort[] | null;
  /** Extra headers (never secrets: use apiKeyEnv for those). */
  headers?: Record<string, string>;
  /** Extra body fields sent on every request. */
  extraBody?: Record<string, unknown>;
  /** Per-model overrides, e.g. `{ "gemma3": { "tools": false } }`. */
  models?: Record<string, Partial<Omit<CompatProfile, "baseURL" | "apiKeyEnv" | "models">>>;
  /** Where these flags come from. */
  source?: string;
};

/**
 * Built-in profiles. Flags come from docs/design/14-agent-agnostic.sources.md §11.3
 * (2026-12-07); where the source did not say, the flag is the conservative choice
 * and `source` says so. Override or add profiles in harnesskit.json
 * (`openaiCompatible.<name>`).
 */
export const BUILTIN_PROFILES: Record<string, CompatProfile> = {
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    tools: true,
    parallelToolCalls: true,
    streamingUsage: false,
    reasoningField: "reasoning_details",
    reasoningEcho: true,
    effortLevels: null,
    source: "openrouter.ai/docs/use-cases/reasoning-tokens: reasoning_details echoed unmodified and in order. Parallel calls are model-dependent; streaming usage not checked.",
  },
  deepseek: {
    baseURL: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: "reasoning_content",
    reasoningEcho: true,
    effortLevels: null,
    source: "api-docs.deepseek.com/guides/thinking_mode: reasoning_content must be passed back inside a tool loop (400 otherwise). Parallel calls and streaming usage not checked.",
  },
  groq: {
    baseURL: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: "reasoning",
    reasoningEcho: false,
    effortLevels: null,
    source: "console.groq.com/docs/reasoning: message.reasoning; echo behaviour undocumented, so not echoed. Parallel calls and streaming usage not checked.",
  },
  together: {
    baseURL: "https://api.together.xyz/v1",
    apiKeyEnv: "TOGETHER_API_KEY",
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: null,
    reasoningEcho: false,
    effortLevels: null,
    source: "Not researched (UNVERIFIED): conservative flags.",
  },
  ollama: {
    baseURL: "http://localhost:11434/v1",
    apiKeyEnv: null,
    tools: true,
    parallelToolCalls: false,
    streamingUsage: true,
    reasoningField: null,
    reasoningEcho: false,
    effortLevels: null,
    source: "docs.ollama.com/api/openai-compatibility: tools yes (model-dependent), no tool_choice, stream_options.include_usage supported, parallel calls not mentioned.",
  },
  vllm: {
    baseURL: "http://localhost:8000/v1",
    apiKeyEnv: "VLLM_API_KEY",
    apiKeyOptional: true,
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: "reasoning_content",
    reasoningEcho: false,
    effortLevels: null,
    source: "docs.vllm.ai tool_calling: needs --enable-auto-tool-choice --tool-call-parser; parallel calls parser-dependent; reasoning_content via --reasoning-parser, not echoed.",
  },
  kaggle: {
    baseURL: "",
    baseURLEnv: "MODEL_PROXY_URL",
    baseURLSuffix: "/openapi",
    baseURLStrip: ["/openapi", "/genai"],
    credentialsFileEnv: "MODEL_PROXY_CREDENTIALS_FILE",
    apiKeyEnv: "MODEL_PROXY_API_KEY",
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: null,
    reasoningEcho: false,
    effortLevels: ["low", "medium", "high"],
    source:
      "Kaggle model proxy (Kaggle Benchmarks): MODEL_PROXY_URL + MODEL_PROXY_API_KEY from `kaggle benchmarks auth` (models.ModelProxyApiService/CreateDefaultModelProxyToken); kaggle-benchmarks 0.6.3 calls <url>/openapi with the OpenAI client and never sends temperature. Models are provider/name, e.g. anthropic/claude-sonnet-5-5. Parallel calls and streaming usage not checked.",
  },
  modal: {
    baseURL: "",
    baseURLEnv: "MODAL_LLM_URL",
    baseURLSuffix: "/v1",
    baseURLStrip: ["/v1"],
    apiKeyEnv: "MODAL_LLM_API_KEY",
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: null,
    reasoningEcho: false,
    effortLevels: null,
    source: "A vLLM OpenAI-compatible server we deploy on Modal (evals/modal/app.py: --enable-auto-tool-choice with a tool-call parser, --api-key). Conservative flags: one tool call per step, no reasoning_effort.",
  },
  lmstudio: {
    baseURL: "http://localhost:1234/v1",
    apiKeyEnv: null,
    tools: true,
    parallelToolCalls: false,
    streamingUsage: false,
    reasoningField: null,
    reasoningEcho: false,
    effortLevels: null,
    source: "lmstudio.ai/docs/developer/openai-compat: implements /v1/chat/completions; tool details not fetched (UNVERIFIED): conservative flags.",
  },
};

export const COMPAT_PROVIDER = "openai-compatible";
const REF_PREFIXES = [COMPAT_PROVIDER, "oai-compat"];

export type CompatRef = { profile: string; model: string };

/** `openai-compatible:<profile>/<model>` (alias `oai-compat:`) → parts. */
export function parseCompatRef(ref: string): CompatRef {
  const i = ref.indexOf(":");
  const prefix = i < 0 ? "" : ref.slice(0, i);
  const rest = i < 0 ? "" : ref.slice(i + 1);
  const slash = rest.indexOf("/");
  if (!REF_PREFIXES.includes(prefix) || slash <= 0 || slash === rest.length - 1) {
    throw new Error(`not an OpenAI-compatible model ref: "${ref}" (expected ${COMPAT_PROVIDER}:<profile>/<model>, e.g. ${COMPAT_PROVIDER}:ollama/llama3.1:8b)`);
  }
  return { profile: rest.slice(0, slash), model: rest.slice(slash + 1) };
}

/** Built-ins merged with configured profiles (configured fields win; new names allowed). */
export function resolveProfile(name: string, configured: Record<string, Partial<CompatProfile>> = {}): CompatProfile {
  const base = BUILTIN_PROFILES[name];
  const over = configured[name];
  if (!base && !over) {
    const known = [...new Set([...Object.keys(BUILTIN_PROFILES), ...Object.keys(configured)])].sort().join(", ");
    throw new Error(`unknown OpenAI-compatible profile "${name}" (known: ${known}). Add it under "openaiCompatible" in harnesskit.json with at least baseURL.`);
  }
  if (!base) {
    if (!over!.baseURL) throw new Error(`OpenAI-compatible profile "${name}" needs a baseURL`);
    // A new endpoint starts from the most conservative flags.
    return { apiKeyEnv: null, tools: true, parallelToolCalls: false, streamingUsage: false, reasoningField: null, reasoningEcho: false, effortLevels: null, ...over, baseURL: over!.baseURL } as CompatProfile;
  }
  return { ...base, ...over, models: { ...base.models, ...over?.models } } as CompatProfile;
}

/** Profile flags for one model (per-model overrides applied). */
export function profileFor(profile: CompatProfile, model: string): CompatProfile {
  const o = profile.models?.[model];
  return o ? { ...profile, ...o } : profile;
}

/** An issued base URL (from env or a credentials file) normalized with the profile's strip and suffix. */
function issuedBase(raw: string, p: CompatProfile): string {
  let base = raw.trim().replace(/\/+$/, "");
  for (const s of p.baseURLStrip ?? []) if (base.endsWith(s)) base = base.slice(0, -s.length);
  return base + (p.baseURLSuffix ?? "");
}

export type CompatAdapterOptions = {
  profile: string;
  /** The resolved profile (see resolveProfile). */
  config: CompatProfile;
  /** API key; default from `config.apiKeyEnv`. */
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
  /** Where `apiKeyEnv` / `baseURLEnv` are read. Default `process.env`. */
  env?: Record<string, string | undefined>;
};

export class OpenAICompatibleAdapter implements ModelAdapter {
  readonly provider: string;
  private readonly profileName: string;
  private readonly profile: CompatProfile;
  private readonly apiKey: string | undefined;
  private readonly credentialsFile: string | undefined;
  /** Models this endpoint refused `reasoning_effort` for. */
  private readonly noEffort = new Set<string>();
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(opts: CompatAdapterOptions) {
    const env = opts.env ?? process.env;
    this.profileName = opts.profile;
    this.profile = opts.config;
    this.provider = `${COMPAT_PROVIDER}:${opts.profile}`;
    this.credentialsFile = opts.config.credentialsFileEnv ? env[opts.config.credentialsFileEnv] || undefined : undefined;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    if (this.credentialsFile) {
      this.apiKey = undefined;
      return;
    }
    if (opts.config.baseURLEnv) {
      const raw = env[opts.config.baseURLEnv] ?? "";
      if (!raw.trim()) throw new Error(`${opts.config.baseURLEnv} is not set (needed for the "${opts.profile}" OpenAI-compatible profile${opts.profile === "kaggle" ? "; run `kaggle benchmarks auth` or set it from the Kaggle model proxy token" : ""})`);
      this.profile = { ...opts.config, baseURL: issuedBase(raw, opts.config) };
    }
    this.apiKey = opts.apiKey ?? (opts.config.apiKeyEnv ? env[opts.config.apiKeyEnv] || undefined : undefined);
    if (!this.apiKey && opts.config.apiKeyEnv && !opts.config.apiKeyOptional) {
      throw new Error(`${opts.config.apiKeyEnv} is not set (needed for the "${opts.profile}" OpenAI-compatible profile)`);
    }
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  async step(req: StepRequest): Promise<StepResult> {
    const { profile, model } = parseCompatRef(req.model);
    if (profile !== this.profileName) throw new Error(`OpenAICompatibleAdapter(${this.profileName}) got a request for profile "${profile}"`);
    let conf = this.profile;
    let apiKey = this.apiKey;
    if (this.credentialsFile) {
      const c = JSON.parse(readFileSync(this.credentialsFile, "utf8")) as { baseUri?: string; token?: string };
      if (!c.baseUri || !c.token) throw new Error(`${this.credentialsFile}: expected {"baseUri", "token"}`);
      conf = { ...conf, baseURL: issuedBase(c.baseUri, conf) };
      apiKey = c.token;
    }
    let flags = profileFor(conf, model);
    if (this.noEffort.has(model)) flags = { ...flags, effortLevels: null };
    let body = toChatRequest(req, model, this.provider, flags);
    const url = `${flags.baseURL.replace(/\/+$/, "")}/chat/completions`;
    const post = () =>
      this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(flags.headers ?? {}), ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
      });
    let res = await post();
    // An endpoint (or one model behind a gateway) that rejects reasoning_effort: retry once without it and stop sending it.
    if (res.status === 400 && "reasoning_effort" in body) {
      const text = await res.clone().text().catch(() => "");
      if (/reasoning|effort|unknown parameter|unsupported/i.test(text)) {
        this.noEffort.add(model);
        flags = { ...flags, effortLevels: null };
        body = toChatRequest(req, model, this.provider, flags);
        res = await post();
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const hint = res.status === 400 && /tool/i.test(text) && req.tools.length > 0 ? ` (the model may not support tool calling; set "tools": false for it in the profile to fail fast)` : "";
      throw Object.assign(new Error(`${this.provider} ${model}: HTTP ${res.status}: ${text.slice(0, 500)}${hint}`), { status: res.status });
    }
    const completion = body["stream"] === true ? await readStream(res) : ((await res.json()) as ChatCompletion);
    return fromChatResponse(completion, req.model, model, this.provider, flags);
  }
}

// ---------------------------------------------------------------------------
// Request mapping

type ChatToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  [reasoning: string]: unknown;
};

/** StepRequest → Chat Completions body. Pure; exported for tests. */
export function toChatRequest(req: StepRequest, model: string, provider: string, flags: CompatProfile): Record<string, unknown> {
  const offersTools = req.tools.length > 0 && req.tool_choice !== "none";
  if (offersTools && !flags.tools) {
    throw Object.assign(new Error(`${provider} ${model} has no tool calling (profile flag tools: false), and this harness needs tools. Pick a tool-capable model or endpoint.`), {
      code: "unsupported_capability",
    });
  }
  let effort: string | undefined;
  if (req.reasoning && flags.effortLevels) {
    // An effort the endpoint does not list is clamped to the nearest one it does (a schedule written for one model family still runs on another).
    const order: Effort[] = ["low", "medium", "high", "xhigh", "max"];
    const want = order.indexOf(req.reasoning.effort);
    if (!flags.effortLevels.includes(req.reasoning.effort) && !req.reasoning.clamp) {
      throw Object.assign(new Error(`${provider} ${model} does not accept reasoning effort "${req.reasoning.effort}" (accepts: ${flags.effortLevels.join(", ")})`), { code: "unsupported_capability" });
    }
    effort = flags.effortLevels.includes(req.reasoning.effort) ? req.reasoning.effort : [...flags.effortLevels].sort((a, b) => Math.abs(order.indexOf(a) - want) - Math.abs(order.indexOf(b) - want))[0];
  }
  const stream = flags.stream === true && flags.streamingUsage;
  const extra = req.provider_options?.[provider];
  return {
    ...(flags.extraBody ?? {}),
    ...(typeof extra === "object" && extra !== null ? (extra as Record<string, unknown>) : {}),
    model,
    messages: toChatMessages(req.system, req.messages, model, provider, flags),
    max_tokens: req.max_output_tokens,
    ...(offersTools
      ? {
          tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
          ...(flags.parallelToolCalls ? {} : { parallel_tool_calls: false }),
        }
      : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

/** Normalized history → chat messages. Tool results become `tool` messages in call order. */
export function toChatMessages(system: string, messages: Message[], model: string, provider: string, flags: CompatProfile): ChatMessage[] {
  const out: ChatMessage[] = system ? [{ role: "system", content: system }] : [];
  const mine = (s: OpaqueSidecar | undefined): boolean => s !== undefined && s.provider === provider && s.model === model;
  for (const m of messages) {
    if (m.role === "assistant") {
      const text = m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      const calls = m.parts.flatMap((p): ChatToolCall[] =>
        p.type === "tool_call" ? [{ id: p.id, type: "function", function: { name: p.name, arguments: rawArguments(p, mine(p.opaque)) } }] : [],
      );
      const msg: ChatMessage = { role: "assistant", content: text === "" && calls.length ? null : text };
      if (calls.length) msg.tool_calls = calls;
      const field = flags.reasoningField;
      if (flags.reasoningEcho && field) {
        for (const p of m.parts) {
          if ((p.type === "text" || p.type === "tool_call") && mine(p.opaque)) {
            const r = (p.opaque!.payload as Record<string, unknown>)[field];
            if (r !== undefined) msg[field] = r;
          }
        }
      }
      if (msg.content === "" && !msg.tool_calls) continue;
      out.push(msg);
      continue;
    }
    let userText = "";
    const flush = () => {
      if (userText !== "") out.push({ role: "user", content: userText });
      userText = "";
    };
    for (const p of m.parts) {
      if (p.type === "text") userText += p.text;
      else if (p.type === "tool_result") {
        flush();
        out.push({ role: "tool", tool_call_id: p.call_id, content: p.content.map((c) => c.text).join("") });
      }
    }
    flush();
  }
  return out;
}

/** The original arguments string when this endpoint and model produced the call, else JSON. */
function rawArguments(p: Extract<Part, { type: "tool_call" }>, mine: boolean): string {
  const original = mine ? (p.opaque?.payload as { arguments?: unknown } | undefined)?.arguments : undefined;
  if (typeof original === "string") return original;
  return typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {});
}

// ---------------------------------------------------------------------------
// Response mapping

export type ChatCompletion = {
  model?: string;
  choices: { message: ChatMessage; finish_reason: string | null }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
    prompt_cache_hit_tokens?: number;
  } | null;
};

/** Chat completion → StepResult. Exported for tests. */
export function fromChatResponse(c: ChatCompletion, ref: string, model: string, provider: string, flags: CompatProfile): StepResult {
  const choice = c.choices?.[0];
  const usage = usageOf(c.usage);
  if (!choice) throw new Error(`${provider} ${model}: response has no choices`);
  const msg = choice.message;
  if (choice.finish_reason === "content_filter") {
    return { message: { role: "assistant", parts: [] }, stop: "refusal", refusal: { category: "content_filter", explanation: null }, usage, model: ref };
  }
  const refusalText = typeof msg["refusal"] === "string" ? (msg["refusal"] as string) : null;
  if (refusalText) {
    return { message: { role: "assistant", parts: [] }, stop: "refusal", refusal: { category: null, explanation: refusalText }, usage, model: ref };
  }

  const parts: Part[] = [];
  if (typeof msg.content === "string" && msg.content !== "") parts.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls ?? []) {
    // The original call rides as a sidecar so the same endpoint gets its exact arguments string back.
    parts.push({ type: "tool_call", id: tc.id, name: tc.function.name, input: parseArguments(tc.function.arguments), opaque: { provider, model, payload: { arguments: tc.function.arguments } } });
  }
  const field = flags.reasoningField;
  const reasoning = field ? msg[field] : undefined;
  if (field && reasoning !== undefined && reasoning !== null && reasoning !== "") {
    if (parts.length === 0) parts.push({ type: "text", text: "" });
    const first = parts[0] as Extract<Part, { type: "text" | "tool_call" }>;
    const payload = { ...((first.opaque?.payload as Record<string, unknown> | undefined) ?? {}), [field]: reasoning };
    first.opaque = { provider, model, payload };
  }

  let stop: Stop = "end_turn";
  if (parts.some((p) => p.type === "tool_call")) stop = "tool_use";
  else if (choice.finish_reason === "length") stop = "max_tokens";
  return { message: { role: "assistant", parts }, stop, usage, model: ref };
}

function parseArguments(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args);
  } catch {
    const repaired = repairToolArguments(args);
    return repaired === undefined ? args : repaired; // unrepaired text: the runtime turns it into an is_error tool result (rule 6)
  }
}

/**
 * Repair tool-call arguments a provider or gateway corrupted, when the intent
 * is unambiguous: Markdown fences or prose around one JSON object, trailing
 * commas, an object cut off before its closing brackets, or the same object
 * sent twice. Anything else returns undefined, and the model is told its
 * arguments were not valid JSON. Deterministic; no model call.
 */
export function repairToolArguments(raw: string): unknown | undefined {
  const tryParse = (t: string): unknown | undefined => {
    try {
      const v = JSON.parse(t) as unknown;
      return v !== null && typeof v === "object" ? v : undefined;
    } catch {
      return undefined;
    }
  };
  let text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  text = text.slice(start);
  // Split into top-level objects by scanning brackets outside strings.
  const stack: string[] = [];
  const objects: string[] = [];
  let inString = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      if (stack.length === 0) from = i;
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return undefined;
      if (stack.length === 0) objects.push(text.slice(from, i + 1));
    }
  }
  const fixCommas = (t: string) => t.replace(/,\s*([}\]])/g, "$1");
  if (stack.length > 0 && objects.length === 0) {
    // Cut off mid-object: close an open string, drop a dangling comma or key, close the brackets.
    let t = text.slice(from) + (inString ? '"' : "");
    t = t.replace(/,\s*$/, "").replace(/,?\s*"[^"]*"\s*:\s*$/, "");
    return tryParse(fixCommas(t + stack.reverse().join("")));
  }
  if (stack.length > 0 || objects.length === 0) return undefined;
  const parsed = objects.map((o) => tryParse(fixCommas(o)));
  if (parsed.some((v) => v === undefined)) return undefined;
  const first = JSON.stringify(parsed[0]);
  return parsed.every((v) => JSON.stringify(v) === first) ? parsed[0] : undefined;
}

function usageOf(u: ChatCompletion["usage"]): Usage {
  if (!u) return { input_tokens: 0, output_tokens: 0 };
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  // Gateways that bill per call report it (the Kaggle model proxy: nanodollars per direction).
  const c = (u as { cost?: Record<string, unknown> }).cost;
  const nanos = c && typeof c === "object" ? Object.entries(c).filter(([k, v]) => /nanodollars$/.test(k) && typeof v === "number").reduce((a, [, v]) => a + (v as number), 0) : 0;
  return {
    input_tokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    output_tokens: u.completion_tokens ?? 0,
    cache_read_tokens: cached,
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
    ...(nanos > 0 ? { cost_usd: Math.round(nanos) / 1e9 } : {}),
  };
}

/** Accumulate an SSE chat-completions stream into one completion. */
export async function readStream(res: Response): Promise<ChatCompletion> {
  const message: ChatMessage = { role: "assistant", content: "" };
  const calls: ChatToolCall[] = [];
  const reasoning: Record<string, string> = {};
  const details: unknown[] = [];
  let finish: string | null = null;
  let usage: ChatCompletion["usage"] = null;
  let modelName: string | undefined;
  const decoder = new TextDecoder();
  let buf = "";
  const reader = res.body!.getReader();
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") return;
    const chunk = JSON.parse(data) as { model?: string; usage?: ChatCompletion["usage"]; choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[] };
    if (chunk.model) modelName = chunk.model;
    if (chunk.usage) usage = chunk.usage;
    for (const ch of chunk.choices ?? []) {
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta ?? {};
      if (typeof d["content"] === "string") message.content += d["content"] as string;
      for (const k of ["reasoning_content", "reasoning"]) if (typeof d[k] === "string") reasoning[k] = (reasoning[k] ?? "") + (d[k] as string);
      if (Array.isArray(d["reasoning_details"])) details.push(...(d["reasoning_details"] as unknown[]));
      if (typeof d["refusal"] === "string") message["refusal"] = ((message["refusal"] as string | undefined) ?? "") + (d["refusal"] as string);
      for (const tc of (d["tool_calls"] as { index: number; id?: string; function?: { name?: string; arguments?: string } }[] | undefined) ?? []) {
        const slot = (calls[tc.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name += tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      handle(buf.slice(0, nl).trimEnd());
      buf = buf.slice(nl + 1);
    }
  }
  handle(buf.trim());
  if (calls.length) message.tool_calls = calls.filter(Boolean);
  Object.assign(message, reasoning);
  if (details.length) message["reasoning_details"] = details;
  return { ...(modelName ? { model: modelName } : {}), choices: [{ message, finish_reason: finish }], usage };
}
