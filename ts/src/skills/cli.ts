/**
 * CLI-ready entry for `harnesskit skills lint <dir>`. The CLI package wires it; this module only
 * formats. Exit codes: 0 clean (or warnings only), 1 errors (or warnings with `strict`), 2 the
 * pack could not be read.
 */

import { relative } from "node:path";
import { lintPack, lintSkill } from "./lint.ts";
import type { LintIssue } from "./lint.ts";
import { loadSkillPack } from "./pack.ts";
import type { SkillPack } from "./pack.ts";

export interface LintCommandOptions {
  /** Treat warnings as failures. */
  strict?: boolean;
  /** Paths in the report are relative to this directory. Default: process.cwd(). */
  cwd?: string;
  format?: "text" | "json";
}

export interface LintCommandResult {
  report: string;
  exitCode: 0 | 1 | 2;
  /** Every issue, with absolute `file` paths. */
  issues: LintIssue[];
}

export function lintCommand(dir: string, opts: LintCommandOptions = {}): LintCommandResult {
  const cwd = opts.cwd ?? process.cwd();
  let pack: SkillPack;
  try {
    pack = loadSkillPack(dir);
  } catch (e) {
    const message = (e as Error).message;
    return { report: opts.format === "json" ? JSON.stringify({ error: message }) + "\n" : `${message}\n`, exitCode: 2, issues: [] };
  }

  const issues = [...pack.skills.flatMap((s) => lintSkill(s)), ...lintPack(pack)];
  const rel = (p: string | undefined) => (p ? relative(cwd, p).split("\\").join("/") : "");
  issues.sort((a, b) => rel(a.file).localeCompare(rel(b.file), "en", { numeric: true }) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule));

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.length - errors;
  const checked = pack.skills.length + pack.problems.length;
  const exitCode = errors > 0 || (opts.strict && warnings > 0) ? 1 : 0;

  if (opts.format === "json") {
    const out = { skills: checked, errors, warnings, issues: issues.map((i) => ({ ...i, file: rel(i.file) })) };
    return { report: JSON.stringify(out, null, 2) + "\n", exitCode, issues };
  }
  const lines = issues.map((i) => `${rel(i.file)}${i.line !== undefined ? `:${i.line}` : ""}  ${i.severity}  ${i.rule}  ${i.message}`);
  lines.push(`${checked} skills checked: ${errors} errors, ${warnings} warnings`);
  return { report: lines.join("\n") + "\n", exitCode, issues };
}
