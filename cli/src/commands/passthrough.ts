import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandSpec } from "../lib/command.ts";
import { CliError } from "../lib/errors.ts";
import { cliRepoRoot, findRepoRoot } from "../lib/paths.ts";

function forward(cmd: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit" });
    const relay = (sig: NodeJS.Signals) => child.kill(sig);
    process.on("SIGINT", relay);
    process.on("SIGTERM", relay);
    child.on("error", (err) => {
      process.off("SIGINT", relay);
      process.off("SIGTERM", relay);
      reject(err);
    });
    child.on("close", (code, signal) => {
      process.off("SIGINT", relay);
      process.off("SIGTERM", relay);
      resolvePromise(code ?? (signal === "SIGINT" ? 130 : 1));
    });
  });
}

export const EVALS_CLI = join("ts", "src", "evals", "cli.ts");

export const evalCmd: CommandSpec = {
  name: "eval",
  group: "repo",
  passthrough: true,
  summary: "Run eval suites (passthrough to ts/src/evals/cli.ts)",
  description: [
    "Forwards every argument to the evals CLI in the HarnessKit checkout",
    "(`node ts/src/evals/cli.ts ...`) and exits with its exit code. Its subcommands:",
    "  list · run <suite> [--model m] [--sanity oracle|null] [--trials N] [--json] · components · report · export",
  ].join("\n"),
  examples: [
    { description: "List suites", command: "harnesskit eval list" },
    { description: "Sanity-check a suite with the oracle", command: "harnesskit eval run coding-tasks --sanity oracle" },
    { description: "Three trials on one model, as JSON", command: "harnesskit eval run coding-tasks --model anthropic:claude-sonnet-5-5 --trials 3 --json" },
  ],
  async run(ctx) {
    const root = findRepoRoot(ctx.cwd) ?? cliRepoRoot();
    const cli = root ? join(root, EVALS_CLI) : undefined;
    if (!root || !cli || !existsSync(cli)) {
      throw new CliError(root ? `The evals CLI is not in this checkout (${EVALS_CLI} is missing).` : "Evals run from a HarnessKit checkout, and none was found.", {
        hint: root ? "The eval runner is being built separately; pull the latest main, then retry." : "Run this inside a HarnessKit checkout (or with the CLI from one).",
        code: "evals_missing",
      });
    }
    return forward(process.execPath, [cli, ...ctx.raw], ctx.cwd);
  },
};

export const conformance: CommandSpec = {
  name: "conformance",
  group: "repo",
  passthrough: true,
  summary: "Run cross-language conformance (repo development)",
  description: [
    "Wraps `python3 conformance/run.py` in a HarnessKit checkout: golden trajectories plus",
    "crash-at-every-position, cross-language resume. Extra arguments select languages (ts py rs).",
    "Python needs `uv sync` in python/ and Rust a `cargo build` first (see the repo Makefile).",
  ].join("\n"),
  examples: [
    { description: "All languages", command: "harnesskit conformance" },
    { description: "TypeScript only", command: "harnesskit conformance ts" },
  ],
  async run(ctx) {
    const root = findRepoRoot(ctx.cwd);
    if (!root) {
      throw new CliError("`harnesskit conformance` is a repo-development command; run it inside a HarnessKit checkout.", {
        hint: "It checks the TS, Python and Rust implementations against each other. Users of copied items don't need it.",
        code: "not_in_repo",
      });
    }
    try {
      return await forward("python3", [join(root, "conformance", "run.py"), ...ctx.raw], root);
    } catch (err) {
      throw new CliError(`Could not start python3: ${err instanceof Error ? err.message : String(err)}`, { hint: "Install Python 3 (see `harnesskit doctor`).", code: "python_missing" });
    }
  },
};
