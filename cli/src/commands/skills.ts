import { resolve } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { bool } from "./shared.ts";

/**
 * `harnesskit skills lint [dir]`: the skills linter (doc 16 §3.2) over a skill
 * pack, `skills/` by default. Exit 0 clean or warnings only, 1 errors (or
 * warnings with --strict), 2 the pack could not be read.
 */
const lint: CommandSpec = {
  name: "lint",
  summary: "Lint a skill pack: format, completion criteria, references, metadata, evals",
  args: [{ name: "dir", description: "Skill pack root (default: ./skills)." }],
  flags: [
    { name: "strict", type: "boolean", description: "Fail on warnings too." },
    { name: "json", type: "boolean", description: "Print issues as JSON." },
  ],
  examples: [
    { description: "Lint the repo's skill pack", command: "harnesskit skills lint" },
    { description: "CI: fail on warnings", command: "harnesskit skills lint skills --strict" },
  ],
  run: runLint,
};

async function runLint(ctx: CommandContext): Promise<number> {
  const dir = resolve(ctx.cwd, ctx.args[0] ?? "skills");
  const { lintCommand } = await import("../../../ts/src/skills/index.ts");
  const r = lintCommand(dir, { strict: bool(ctx, "strict"), cwd: ctx.cwd, format: bool(ctx, "json") ? "json" : "text" });
  process.stdout.write(r.report.endsWith("\n") ? r.report : `${r.report}\n`);
  return r.exitCode;
}

export const skills: CommandSpec = {
  name: "skills",
  group: "project",
  summary: "Work with skill packs (lint)",
  subcommands: [lint],
  examples: lint.examples ?? [],
};
