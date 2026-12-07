import type { CommandContext, FlagSpec } from "../lib/command.ts";
import { loadConfig, type LoadedConfig } from "../lib/config.ts";
import { displayPath } from "../lib/paths.ts";
import { resolveRegistry, type ResolvedRegistry } from "../lib/registry.ts";

export const REGISTRY_FLAG: FlagSpec = {
  name: "registry",
  short: "r",
  type: "string",
  valueName: "path|url",
  description: "Registry to use: a checkout's registry/ dir, a built registry/r/ dir, or an http(s) URL to one.",
};

export function str(ctx: CommandContext, name: string): string | undefined {
  const v = ctx.flags[name];
  return typeof v === "string" ? v : undefined;
}

export function bool(ctx: CommandContext, name: string): boolean {
  return ctx.flags[name] === true;
}

export function registryFor(ctx: CommandContext, config: LoadedConfig | null = loadConfig(ctx.cwd)): ResolvedRegistry {
  return resolveRegistry({
    flag: str(ctx, "registry"),
    config: config ? { registry: config.config.registry, dir: config.dir } : undefined,
    env: process.env["HARNESSKIT_REGISTRY"] || undefined,
    cwd: ctx.cwd,
  });
}

export function describeRegistry(r: ResolvedRegistry, cwd: string): string {
  const where = r.source.kind === "url" ? r.source.location : displayPath(r.source.location, cwd);
  const from = { flag: "--registry", config: "harnesskit.json", env: "HARNESSKIT_REGISTRY", default: "local checkout" }[r.from];
  return `${where} (${from})`;
}
