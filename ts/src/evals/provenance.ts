import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";

/** What every result records about where it came from (design doc 06 §5, §7). */
export type Provenance = {
  git_sha: string | null;
  git_dirty: boolean | null;
  spec_version: string;
  suite_version: string | null;
  harness: string | null;
  harness_version: string | null;
  model: string | null;
  adapter: string;
  date: string;
  node_version: string;
  platform: string;
  trial_seeds: number[];
  command: string;
};

export function gitInfo(): { sha: string | null; dirty: boolean | null } {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { sha, dirty: status.length > 0 };
  } catch {
    return { sha: null, dirty: null };
  }
}

/** The engine's version (the hk-harness crate), which records and journals follow. */
export function specVersion(): string {
  const p = join(REPO_ROOT, "rust", "crates", "hk-harness", "Cargo.toml");
  const m = existsSync(p) ? /^version = "([^"]+)"/m.exec(readFileSync(p, "utf8")) : null;
  return m ? `harnesskit/${m[1]}` : "unknown";
}

export function provenance(init: Partial<Provenance> & { adapter: string; command: string }): Provenance {
  const git = gitInfo();
  return {
    git_sha: git.sha,
    git_dirty: git.dirty,
    spec_version: specVersion(),
    suite_version: null,
    harness: null,
    harness_version: null,
    model: null,
    date: new Date().toISOString(),
    node_version: process.version,
    platform: `${process.platform}-${process.arch}`,
    trial_seeds: [],
    ...init,
  };
}
