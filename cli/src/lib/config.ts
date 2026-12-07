import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.ts";

/**
 * harnesskit.json: per-project settings, like shadcn's components.json.
 *
 *   version     always 1
 *   language    "ts" (Python and Rust registries are not built yet)
 *   installDir  where `add` copies items, relative to this file
 *   registry    path or http(s) URL of a registry, or null for the default
 *   models      default model refs for `run` (<provider>:<model-id>)
 *   environment optional: "local" (default), "docker" (with `image`) or
 *               "devcontainer" (reuses .devcontainer/devcontainer.json's image).
 *               HarnessKit never builds images (ADR-015).
 *   image       OCI image for "docker" (or the image you built from a devcontainer)
 *   openaiCompatible  optional: OpenAI-compatible endpoint profiles, by name, for
 *               model refs `openai-compatible:<profile>/<model>`. Each entry
 *               overrides a built-in profile (openrouter, deepseek, groq, together,
 *               ollama, vllm, lmstudio) or defines a new one (baseURL required).
 *               Keys go in env vars named by apiKeyEnv, never in this file.
 *   github      optional: { repo: "owner/name" } when the origin remote is not
 *               the GitHub repository to triage in (serve's triage harness).
 *   search      optional: { order: ["brave", "tavily", "exa", "searxng"] }, the
 *               web search providers to try, in order (research; else env
 *               HARNESSKIT_WEB_SEARCH, else each provider's default priority).
 */
export const CONFIG_FILE = "harnesskit.json";

export const DEFAULT_MODELS = {
  main: "anthropic:claude-opus-5-5",
  reviewer: "anthropic:claude-sonnet-5-5",
  worker: "anthropic:claude-haiku-5-5",
} as const;

export type Models = { main: string; reviewer: string; worker: string };

export type HarnessKitConfig = {
  version: 1;
  language: "ts";
  installDir: string;
  registry: string | null;
  models: Models;
  environment?: Environment;
  image?: string;
  openaiCompatible?: Record<string, CompatProfileConfig>;
  github?: { repo?: string };
  search?: { order?: string[] };
};

/** One `openaiCompatible` entry (see ts/src/adapters/openai-compatible.ts CompatProfile). */
export type CompatProfileConfig = {
  baseURL?: string;
  apiKeyEnv?: string | null;
  apiKeyOptional?: boolean;
  tools?: boolean;
  parallelToolCalls?: boolean;
  streamingUsage?: boolean;
  stream?: boolean;
  reasoningField?: "reasoning_content" | "reasoning_details" | "reasoning" | null;
  reasoningEcho?: boolean;
  effortLevels?: ("low" | "medium" | "high" | "xhigh" | "max")[] | null;
  headers?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  models?: Record<string, Omit<CompatProfileConfig, "baseURL" | "apiKeyEnv" | "models">>;
};

const COMPAT_BOOL = ["apiKeyOptional", "tools", "parallelToolCalls", "streamingUsage", "stream", "reasoningEcho"];
const COMPAT_KEYS = new Set([...COMPAT_BOOL, "baseURL", "apiKeyEnv", "reasoningField", "effortLevels", "headers", "extraBody", "models", "source"]);
const BUILTIN_COMPAT = new Set(["openrouter", "deepseek", "groq", "together", "ollama", "vllm", "lmstudio"]);

function validateCompat(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [`"openaiCompatible" must be an object of profiles`];
  const problems: string[] = [];
  for (const [name, prof] of Object.entries(raw as Record<string, unknown>)) {
    const at = `"openaiCompatible.${name}"`;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) problems.push(`${at}: profile names use a-z, 0-9, - and _`);
    if (typeof prof !== "object" || prof === null || Array.isArray(prof)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    const o = prof as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!COMPAT_KEYS.has(k)) problems.push(`${at}: unknown key "${k}"`);
    if (o["baseURL"] !== undefined && (typeof o["baseURL"] !== "string" || !/^https?:\/\//.test(o["baseURL"]))) problems.push(`${at}.baseURL must be an http(s) URL`);
    if (o["baseURL"] === undefined && !BUILTIN_COMPAT.has(name)) problems.push(`${at} is not a built-in profile, so it needs "baseURL"`);
    if (o["apiKeyEnv"] !== undefined && o["apiKeyEnv"] !== null && (typeof o["apiKeyEnv"] !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(o["apiKeyEnv"]))) {
      problems.push(`${at}.apiKeyEnv must be an env var name (the key itself never goes in this file) or null`);
    }
    for (const k of COMPAT_BOOL) if (o[k] !== undefined && typeof o[k] !== "boolean") problems.push(`${at}.${k} must be true or false`);
    if (o["reasoningField"] !== undefined && o["reasoningField"] !== null && !["reasoning_content", "reasoning_details", "reasoning"].includes(o["reasoningField"] as string)) {
      problems.push(`${at}.reasoningField must be reasoning_content, reasoning_details, reasoning or null`);
    }
  }
  return problems;
}

/** `github` and `search`: shapes only, so a provider added to the research recipe needs no CLI change. */
function validateIntegrations(o: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const obj = (key: string, keys: string[]): Record<string, unknown> | undefined => {
    const v = o[key];
    if (v === undefined) return undefined;
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      problems.push(`"${key}" must be an object`);
      return undefined;
    }
    for (const k of Object.keys(v)) if (!keys.includes(k)) problems.push(`"${key}": unknown key "${k}"`);
    return v as Record<string, unknown>;
  };
  const gh = obj("github", ["repo"]);
  if (gh && gh["repo"] !== undefined && (typeof gh["repo"] !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(gh["repo"]))) problems.push(`"github.repo" must be "owner/name"`);
  const search = obj("search", ["order"]);
  const order = search?.["order"];
  if (order !== undefined && (!Array.isArray(order) || !order.every((x) => typeof x === "string" && /^[a-z][a-z0-9_-]*$/.test(x)))) {
    problems.push(`"search.order" must be a list of provider ids, e.g. ["brave", "tavily", "exa", "searxng"]`);
  }
  return problems;
}

export const ENVIRONMENTS = ["local", "docker", "devcontainer"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LANGUAGES = ["ts"] as const;

export function defaultConfig(): HarnessKitConfig {
  return { version: 1, language: "ts", installDir: "harness", registry: null, models: { ...DEFAULT_MODELS } };
}

/** <provider>:<model-id>. The id may contain ":" and "/" (openai-compatible:ollama/llama3.1:8b). */
export const MODEL_REF = /^[a-z][a-z0-9-]*:\S+$/;

/** Every problem with a parsed config, as human-readable strings. Empty when valid. */
export function validateConfig(raw: unknown): string[] {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["must be a JSON object"];
  const o = raw as Record<string, unknown>;
  const known = new Set(["$schema", "version", "language", "installDir", "registry", "models", "environment", "image", "openaiCompatible", "github", "search"]);
  for (const k of Object.keys(o)) if (!known.has(k)) problems.push(`unknown key "${k}"`);
  if (o["version"] !== 1) problems.push(`"version" must be 1`);
  if (!LANGUAGES.includes(o["language"] as "ts")) problems.push(`"language" must be one of: ${LANGUAGES.join(", ")} (Python and Rust registries are not built yet)`);
  const dir = o["installDir"];
  if (typeof dir !== "string" || dir.trim() === "") problems.push(`"installDir" must be a non-empty string`);
  else if (dir.startsWith("/") || dir.split(/[\\/]/).includes("..")) problems.push(`"installDir" must be a relative path inside the project`);
  if (o["registry"] !== null && typeof o["registry"] !== "string") problems.push(`"registry" must be a path, an http(s) URL, or null`);
  const m = o["models"];
  if (typeof m !== "object" || m === null) problems.push(`"models" must be an object with main, reviewer and worker`);
  else {
    for (const role of ["main", "reviewer", "worker"]) {
      const v = (m as Record<string, unknown>)[role];
      if (typeof v !== "string" || !MODEL_REF.test(v)) problems.push(`"models.${role}" must be a model ref like "anthropic:claude-opus-5-5"`);
    }
  }
  const env = o["environment"];
  if (env !== undefined && !ENVIRONMENTS.includes(env as Environment)) problems.push(`"environment" must be one of: ${ENVIRONMENTS.join(", ")}`);
  const image = o["image"];
  if (image !== undefined && (typeof image !== "string" || image.trim() === "")) problems.push(`"image" must be a non-empty OCI image reference`);
  if (o["openaiCompatible"] !== undefined) problems.push(...validateCompat(o["openaiCompatible"]));
  problems.push(...validateIntegrations(o));
  if (env === "docker" && image === undefined) problems.push(`"environment": "docker" needs "image" (an image you build or pull; HarnessKit does not build images)`);
  return problems;
}

export type LoadedConfig = { path: string; dir: string; config: HarnessKitConfig };

export function configPath(cwd: string): string {
  return join(cwd, CONFIG_FILE);
}

/** Load and validate harnesskit.json from `cwd`. Returns null when absent; throws a CliError when invalid. */
export function loadConfig(cwd: string): LoadedConfig | null {
  const path = configPath(cwd);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`${CONFIG_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, {
      hint: `Fix the file, or recreate it with \`harnesskit init --force\`.`,
      code: "config_invalid",
    });
  }
  const problems = validateConfig(raw);
  if (problems.length) {
    throw new CliError(`${CONFIG_FILE} is invalid: ${problems.join("; ")}.`, {
      hint: `See the config reference in cli/README.md, or recreate it with \`harnesskit init --force\`.`,
      code: "config_invalid",
    });
  }
  return { path, dir: cwd, config: raw as HarnessKitConfig };
}

export function writeConfig(cwd: string, config: HarnessKitConfig): string {
  const path = configPath(cwd);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}
