import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

const LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

/** Lockfile nearest to cwd wins; then the invoking package manager; then npm. */
export function detectPackageManager(cwd: string, env: NodeJS.ProcessEnv = process.env): PackageManager {
  let dir = resolve(cwd);
  for (;;) {
    for (const [file, pm] of LOCKFILES) if (existsSync(join(dir, file))) return pm;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const ua = env["npm_config_user_agent"] ?? "";
  for (const pm of ["pnpm", "yarn", "bun"] as const) if (ua.startsWith(`${pm}/`)) return pm;
  return "npm";
}

export function installArgs(pm: PackageManager, deps: string[], dev: boolean): string[] {
  const verb = pm === "npm" ? "install" : "add";
  const devFlag = dev ? [pm === "bun" ? "-d" : "-D"] : [];
  return [verb, ...devFlag, ...deps];
}

/** Names already declared in the project's package.json (any dependency field). */
export function declaredDependencies(cwd: string): Set<string> | null {
  const p = join(cwd, "package.json");
  if (!existsSync(p)) return null;
  try {
    const pkg = JSON.parse(readFileSync(p, "utf8")) as Record<string, Record<string, string> | undefined>;
    return new Set(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) => Object.keys(pkg[k] ?? {})));
  } catch {
    return null;
  }
}
