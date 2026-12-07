import { join, resolve } from "node:path";

/** Repository layout, resolved from this file so the CLI works from any cwd. */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
export const EVALS_DIR = join(REPO_ROOT, "evals");
export const SUITES_DIR = join(EVALS_DIR, "suites");
export const COMPONENTS_DIR = join(EVALS_DIR, "components");
export const RESULTS_DIR = join(EVALS_DIR, "results");
export const RUNS_DIR = join(RESULTS_DIR, "runs");
export const LATEST_PATH = join(RESULTS_DIR, "latest.json");
export const CAPABILITIES_DIR = join(REPO_ROOT, "capabilities");
export const CLI_PATH = "ts/src/evals/cli.ts";

/** Path relative to the repo root, for links in committed results. */
export function repoRel(p: string): string {
  const r = resolve(p);
  return r.startsWith(REPO_ROOT + "/") ? r.slice(REPO_ROOT.length + 1) : r;
}
