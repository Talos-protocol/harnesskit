import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The part of `harnesskit.json` the server reads (shape owned by
 * cli/src/lib/config.ts: `models`, `openaiCompatible`). The file holds model
 * refs and env var *names*, never keys. Embedders may pass extra settings
 * through `SessionManagerOptions.config` (`github.repo`, `search.order`),
 * which the CLI schema does not have yet.
 */
export type ServeConfig = {
  models?: { main?: string; reviewer?: string; worker?: string };
  openaiCompatible?: Record<string, Record<string, unknown>>;
  /** `owner/name` when the origin remote is not the GitHub repository to triage in. */
  github?: { repo?: string };
  /** `web.search` provider ids in the user's order (else env HARNESSKIT_WEB_SEARCH). */
  search?: { order?: string[] };
};

export const CONFIG_FILE = "harnesskit.json";

/** Defaults the CLI writes on `init` (cli/src/lib/config.ts DEFAULT_MODELS). */
export const DEFAULT_MODELS = { main: "anthropic:claude-opus-5-5", reviewer: "anthropic:claude-sonnet-5-5", worker: "anthropic:claude-haiku-5-5" } as const;

/** Read `<root>/harnesskit.json`. Absent: `{}`. Unreadable: `{}` plus the problem, so only harnesses that need it fail. */
export function loadServeConfig(root: string): { config: ServeConfig; problem?: string } {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) return { config: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { config: {}, problem: `${CONFIG_FILE} is not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { config: {}, problem: `${CONFIG_FILE} must be a JSON object` };
  const o = raw as Record<string, unknown>;
  const config: ServeConfig = {};
  const m = o["models"];
  if (typeof m === "object" && m !== null) {
    const models: NonNullable<ServeConfig["models"]> = {};
    for (const role of ["main", "reviewer", "worker"] as const) {
      const v = (m as Record<string, unknown>)[role];
      if (typeof v === "string" && v) models[role] = v;
    }
    config.models = models;
  }
  if (typeof o["openaiCompatible"] === "object" && o["openaiCompatible"] !== null) config.openaiCompatible = o["openaiCompatible"] as ServeConfig["openaiCompatible"];
  return { config };
}
