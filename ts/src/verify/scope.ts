import { globMatch, shellArg } from "../kernel/index.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";

/**
 * Diff scope (verify, gate `diff.scoped`): which files a change touched,
 * derived from git (never from the agent's account), and which of them fall
 * outside the allowed globs or inside the denied ones.
 */

export type ScopeText = {
  /** Default "is outside the allowed paths". */
  outside?: string;
  /** Default "is on the do-not-modify list". */
  denied?: string;
};

/** `<file> <reason>` for every file outside `allow`, then for every file matching `deny`. */
export function scopeViolations(files: readonly string[], allow: readonly string[], deny: readonly string[] = [], text: ScopeText = {}): string[] {
  return [
    ...files.filter((f) => !allow.some((g) => globMatch(g, f))).map((f) => `${f} ${text.outside ?? "is outside the allowed paths"}`),
    ...files.filter((f) => deny.some((g) => globMatch(g, f))).map((f) => `${f} ${text.denied ?? "is on the do-not-modify list"}`),
  ];
}

/**
 * Files that differ from `base`, sorted. By default the work tree (tracked
 * changes plus untracked files, honoring .gitignore); with `committed`, the
 * commits `base..HEAD`. Paths matching `ignore` (default `.harness/**`) are left out.
 */
export async function changedFiles(sb: Sandbox, base: string, opts: { committed?: boolean; ignore?: readonly string[] } = {}): Promise<string[]> {
  const cmd = opts.committed ? `git diff --name-only ${shellArg(`${base}..HEAD`)}` : `git diff --name-only ${shellArg(base)} -- . && git ls-files --others --exclude-standard`;
  const r = await sb.exec(cmd);
  if (r.exit_code !== 0) throw new Error(`changed files: ${r.stderr || r.stdout}`);
  const ignore = opts.ignore ?? [".harness/**"];
  return [...new Set(r.stdout.split("\n").filter(Boolean))].filter((f) => !ignore.some((g) => globMatch(g, f))).sort();
}
