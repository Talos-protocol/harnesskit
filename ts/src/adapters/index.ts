import type { ModelAdapter, ModelRef, StepRequest, StepResult } from "../core/types.ts";
import type { CompatProfile } from "./openai-compatible.ts";

/**
 * Adapter registry: one place that turns a model ref into an adapter, used by
 * both CLIs (ts/src/cli.ts and cli/src/commands/run.ts) and by `harnesskit doctor`.
 *
 *   anthropic:<model>                          Anthropic Messages API      ANTHROPIC_API_KEY
 *   openai:<model>                             OpenAI Responses API        OPENAI_API_KEY
 *   gemini:<model>   (alias google:<model>)    Gemini generateContent      GEMINI_API_KEY or GOOGLE_API_KEY
 *   openai-compatible:<profile>/<model>        Chat Completions endpoint   the profile's apiKeyEnv (or none)
 *
 * The provider is everything before the first ":"; the model id is the rest and
 * may contain ":" and "/" (Ollama tags, OpenRouter vendor prefixes). SDKs are
 * imported lazily, so an Anthropic-only run never loads the OpenAI or Google SDK.
 */
export const PROVIDERS = ["anthropic", "openai", "gemini", "openai-compatible"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

const ALIASES: Record<string, ProviderName> = { google: "gemini", "oai-compat": "openai-compatible" };

export type AdapterOptions = {
  /** Profiles from harnesskit.json `openaiCompatible` (merged over the built-ins). */
  openaiCompatible?: Record<string, Partial<CompatProfile>>;
  /** Environment to read keys from. Default process.env. */
  env?: Record<string, string | undefined>;
  /** Transport override for the OpenAI and OpenAI-compatible adapters (tests). */
  fetch?: typeof globalThis.fetch;
};

export class UnknownProviderError extends Error {
  readonly code = "unknown_provider";
  readonly provider: string;
  constructor(provider: string, ref: string) {
    super(`No adapter for provider "${provider}" (model ${ref}). Available: ${PROVIDERS.join(", ")}.`);
    this.name = "UnknownProviderError";
    this.provider = provider;
  }
}

export class MissingApiKeyError extends Error {
  readonly code = "missing_api_key";
  readonly envVars: string[];
  constructor(envVars: string[], ref: string) {
    super(`${envVars[0]} is not set (needed for ${ref}${envVars.length > 1 ? `; ${envVars.slice(1).join(" or ")} also works` : ""}).`);
    this.name = "MissingApiKeyError";
    this.envVars = envVars;
  }
}

export type ParsedRef = { provider: ProviderName; model: string; profile?: string };

/** Split a model ref into provider (aliases resolved), model id and, for compat refs, profile. */
export function parseModelRef(ref: ModelRef): ParsedRef {
  const i = ref.indexOf(":");
  if (i <= 0 || i === ref.length - 1) throw new Error(`Invalid model ref "${ref}": expected <provider>:<model-id>, e.g. anthropic:claude-opus-5-5`);
  const raw = ref.slice(0, i);
  const provider = (ALIASES[raw] ?? raw) as ProviderName;
  if (!PROVIDERS.includes(provider)) throw new UnknownProviderError(raw, ref);
  const model = ref.slice(i + 1);
  if (provider !== "openai-compatible") return { provider, model };
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) throw new Error(`Invalid model ref "${ref}": expected openai-compatible:<profile>/<model>, e.g. openai-compatible:ollama/llama3.1:8b`);
  return { provider, profile: model.slice(0, slash), model: model.slice(slash + 1) };
}

/**
 * The adapter instance a ref needs. Refs with the same key can share one adapter
 * (and one cassette wrapper): every provider's adapter serves all of its models;
 * each OpenAI-compatible profile is its own endpoint.
 */
export function adapterKey(ref: ModelRef): string {
  const p = parseModelRef(ref);
  return p.profile !== undefined ? `${p.provider}:${p.profile}` : p.provider;
}

export type Credential = {
  /** Display name: "anthropic", "openai", "gemini" or "openai-compatible:<profile>". */
  key: string;
  /** Env vars that can hold the key, in priority order. Empty: no key needed. */
  envVars: string[];
  /** A missing key is acceptable (local endpoints). */
  optional: boolean;
  /** Env vars naming a credentials file that also satisfies the check (short-lived keys renewed during a run). */
  fileEnvVars?: string[];
};

/** Which env var(s) a live call for this ref needs. Never reads the values. */
export async function credentialFor(ref: ModelRef, opts: AdapterOptions = {}): Promise<Credential> {
  const p = parseModelRef(ref);
  switch (p.provider) {
    case "anthropic":
      return { key: "anthropic", envVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], optional: false };
    case "openai":
      return { key: "openai", envVars: ["OPENAI_API_KEY"], optional: false };
    case "gemini":
      return { key: "gemini", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], optional: false };
    case "openai-compatible": {
      const { resolveProfile } = await import("./openai-compatible.ts");
      const prof = resolveProfile(p.profile!, opts.openaiCompatible);
      return { key: `openai-compatible:${p.profile}`, envVars: prof.apiKeyEnv ? [prof.apiKeyEnv] : [], optional: prof.apiKeyEnv === null || prof.apiKeyOptional === true, ...(prof.credentialsFileEnv ? { fileEnvVars: [prof.credentialsFileEnv] } : {}) };
    }
  }
}

/** True when the env holds a usable key for this credential (or none is needed). */
export function hasCredential(c: Credential, env: Record<string, string | undefined> = process.env): boolean {
  return c.optional || c.envVars.some((v) => !!env[v]) || (c.fileEnvVars ?? []).some((v) => !!env[v]);
}

/**
 * A live adapter for `ref`. Throws UnknownProviderError for an unknown provider and
 * MissingApiKeyError when the key is absent, both before any network call.
 */
export async function adapterFor(ref: ModelRef, opts: AdapterOptions = {}): Promise<ModelAdapter> {
  const env = opts.env ?? process.env;
  const p = parseModelRef(ref);
  const cred = await credentialFor(ref, opts);
  if (!hasCredential(cred, env)) throw new MissingApiKeyError(cred.envVars, ref);
  const key = cred.envVars.map((v) => env[v]).find((v) => !!v);
  switch (p.provider) {
    case "anthropic": {
      const [{ AnthropicAdapter }, { default: Anthropic }] = await Promise.all([import("./anthropic.ts"), import("@anthropic-ai/sdk")]);
      const client = env["ANTHROPIC_API_KEY"] ? new Anthropic({ apiKey: env["ANTHROPIC_API_KEY"] }) : new Anthropic({ authToken: env["ANTHROPIC_AUTH_TOKEN"] ?? null });
      return new AnthropicAdapter({ client });
    }
    case "openai": {
      const { OpenAIAdapter } = await import("./openai.ts");
      return new OpenAIAdapter({ ...(key ? { apiKey: key } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    }
    case "gemini": {
      const { GeminiAdapter } = await import("./gemini.ts");
      return new GeminiAdapter(key ? { apiKey: key } : {});
    }
    case "openai-compatible": {
      const { OpenAICompatibleAdapter, resolveProfile } = await import("./openai-compatible.ts");
      const config = resolveProfile(p.profile!, opts.openaiCompatible);
      return new OpenAICompatibleAdapter({ profile: p.profile!, config, ...(key ? { apiKey: key } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    }
  }
}

/**
 * One adapter that serves every model ref by dispatching to `adapterFor`, with one
 * instance per adapter key. Lets a single CassetteAdapter wrap a mixed-provider run
 * (main on one provider, worker on another) so all of it lands in one recording.
 * Call `prepare(ref)` up front to fail on unknown providers or missing keys before
 * the run starts.
 */
export class ModelRouter implements ModelAdapter {
  readonly provider = "router";
  private readonly opts: AdapterOptions;
  private readonly adapters = new Map<string, Promise<ModelAdapter>>();

  constructor(opts: AdapterOptions = {}) {
    this.opts = opts;
  }

  prepare(ref: ModelRef): Promise<ModelAdapter> {
    const key = adapterKey(ref);
    let a = this.adapters.get(key);
    if (!a) {
      a = adapterFor(ref, this.opts);
      this.adapters.set(key, a);
      a.catch(() => this.adapters.delete(key));
    }
    return a;
  }

  async step(req: StepRequest): Promise<StepResult> {
    return (await this.prepare(req.model)).step(req);
  }
}
