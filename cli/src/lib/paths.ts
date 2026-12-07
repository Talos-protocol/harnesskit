import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** True if `dir` is the root of a HarnessKit checkout. */
export function isRepoRoot(dir: string): boolean {
  return existsSync(join(dir, "registry", "registry.json")) && existsSync(join(dir, "ts", "src", "core", "types.ts"));
}

function walkUp(start: string, pred: (dir: string) => boolean): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (pred(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The checkout containing `start` (walking up), if any. */
export function findRepoRoot(start: string): string | undefined {
  return walkUp(start, isRepoRoot);
}

/** The checkout this CLI is running from (cli/src/lib → repo), if it runs from source. */
export function cliRepoRoot(): string | undefined {
  const candidate = resolve(HERE, "..", "..", "..");
  return isRepoRoot(candidate) ? candidate : undefined;
}

let cachedVersion: string | undefined;
export function cliVersion(): string {
  if (cachedVersion) return cachedVersion;
  const dir = walkUp(HERE, (d) => {
    const p = join(d, "package.json");
    if (!existsSync(p)) return false;
    try {
      return JSON.parse(readFileSync(p, "utf8")).name === "harnesskit";
    } catch {
      return false;
    }
  });
  cachedVersion = dir ? String(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version) : "0.0.0";
  return cachedVersion;
}

/** Display a path relative to cwd when it is inside it. */
export function displayPath(p: string, cwd = process.cwd()): string {
  const rel = relative(cwd, p);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel)) return rel;
  return p;
}

export const toPosix = (p: string): string => p.split(sep).join("/");
