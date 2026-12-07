import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * `.harness/active.json`: the run the host is driving in this worktree
 * (doc 16 §3.9). `hk_open` writes it and every state change refreshes it;
 * `harnesskit hook pre-tool` reads it to find whose guards apply. It is
 * removed when the run ends.
 */
export const ACTIVE_FILE = join(".harness", "active.json");

export type ActiveRun = {
  run_id: string;
  harness: string;
  phase: string | null;
  label: string | null;
  attempt: number | null;
  state: string;
};

export function readActive(root: string): ActiveRun | undefined {
  const path = join(root, ACTIVE_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const a = JSON.parse(readFileSync(path, "utf8")) as ActiveRun;
    return typeof a?.run_id === "string" && typeof a.harness === "string" ? a : undefined;
  } catch {
    return undefined;
  }
}

/** Atomic write (temp file + rename), so a hook never reads half a file. */
export function writeActive(root: string, a: ActiveRun): void {
  const path = join(root, ACTIVE_FILE);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(a, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Remove active.json if it names this run. */
export function clearActive(root: string, runId: string): void {
  if (readActive(root)?.run_id === runId) rmSync(join(root, ACTIVE_FILE), { force: true });
}

/**
 * The worktree whose `.harness/active.json` applies to `start`: the nearest
 * ancestor that has one, stopping at the repository root (the first
 * directory with `.git`). Undefined when there is none.
 */
export function findActiveRoot(start: string): string | undefined {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, ACTIVE_FILE))) return dir;
    if (existsSync(join(dir, ".git"))) return undefined;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}
