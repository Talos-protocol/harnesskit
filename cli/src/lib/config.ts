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
};

export const ENVIRONMENTS = ["local", "docker", "devcontainer"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const LANGUAGES = ["ts"] as const;

export function defaultConfig(): HarnessKitConfig {
  return { version: 1, language: "ts", installDir: "harness", registry: null, models: { ...DEFAULT_MODELS } };
}

const MODEL_REF = /^[a-z][a-z0-9-]*:[^\s:]+$/;

/** Every problem with a parsed config, as human-readable strings. Empty when valid. */
export function validateConfig(raw: unknown): string[] {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["must be a JSON object"];
  const o = raw as Record<string, unknown>;
  const known = new Set(["$schema", "version", "language", "installDir", "registry", "models", "environment", "image"]);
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
