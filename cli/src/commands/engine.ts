import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import { CliError } from "../lib/errors.ts";
import { displayPath } from "../lib/paths.ts";
import { str } from "./shared.ts";

/**
 * `harnesskit engine`: the native engine behind code context and project memory (docs 20 and 21).
 * The binary is found (or, in a HarnessKit checkout, built) by the ts/ engine package; this command
 * starts its MCP server for host agents and reports its state.
 */

type EngineMod = typeof import("../../../ts/src/engine/index.ts");

async function binary(): Promise<string> {
  const mod: EngineMod = await import("../../../ts/src/engine/index.ts");
  try {
    return mod.resolveEngineBinary();
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), {
      hint: "Inside the HarnessKit repository: `make engine` (or `cargo build --release -p hk-engine` in rust/). Elsewhere: set HK_ENGINE_BIN or put hk-engine on PATH.",
      code: "engine_not_found",
    });
  }
}

/** A host that does not expand `${CLAUDE_PROJECT_DIR:-.}` / `${workspaceFolder}` passes it literally: fall back to the cwd. */
function rootOf(ctx: CommandContext): string {
  const raw = str(ctx, "root");
  return raw && !raw.includes("${") ? resolve(ctx.cwd, raw) : ctx.cwd;
}

const ROOT_FLAG = { name: "root", type: "string" as const, valueName: "dir", description: "Repository (default: the working directory)." };

const mcp: CommandSpec = {
  name: "mcp",
  summary: "Run the engine's MCP server on stdio (code context and project memory tools)",
  description: [
    "What a host's `harnesskit-engine` MCP entry runs (written by `init --agent`). Tools: context_pack,",
    "code_locate, code_map, code_symbol, code_expand, code_slice, code_index_status, memory_search,",
    "memory_remember, memory_timeline, memory_feedback. The code index lives in .harness/index/ and",
    "memory in .harness/memory/memory.db (SQLite).",
  ].join("\n"),
  flags: [ROOT_FLAG],
  examples: [{ description: "What a host's MCP entry runs", command: "harnesskit engine mcp --root ." }],
  async run(ctx) {
    const bin = await binary();
    const child = spawn(bin, ["mcp", "--root", rootOf(ctx)], { stdio: "inherit" });
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    process.on("SIGINT", forward("SIGINT"));
    process.on("SIGTERM", forward("SIGTERM"));
    return new Promise<number>((done) => {
      child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
      child.on("error", () => done(1));
    });
  },
};

export type EngineStatus = {
  binary: string;
  version: string | null;
  root: string;
  memory: { path: string; exists: boolean; items?: number; seq?: number; by_kind?: Record<string, number>; by_status?: Record<string, number> };
  code_index: { path: string; exists: boolean };
};

/** The engine binary, its version, and what it stores for `root` (without building anything). */
export async function engineStatus(root: string, bin?: string): Promise<EngineStatus> {
  const b = bin ?? (await binary());
  const v = spawnSync(b, ["--version"], { encoding: "utf8", timeout: 10_000 });
  const version = v.status === 0 ? v.stdout.trim().split(/\s+/).pop() ?? null : null;
  const dbPath = join(root, ".harness", "memory", "memory.db");
  const memory: EngineStatus["memory"] = { path: dbPath, exists: existsSync(dbPath) };
  if (memory.exists) {
    const s = spawnSync(b, ["memory", "stats", "--root", root], { encoding: "utf8", timeout: 60_000 });
    if (s.status === 0) {
      const j = JSON.parse(s.stdout) as { items: number; snapshot: { seq: number }; by_kind: Record<string, number>; by_status: Record<string, number> };
      Object.assign(memory, { items: j.items, seq: j.snapshot.seq, by_kind: j.by_kind, by_status: j.by_status });
    }
  }
  const indexPath = join(root, ".harness", "index", "context.base");
  return { binary: b, version, root, memory, code_index: { path: indexPath, exists: existsSync(indexPath) } };
}

const status: CommandSpec = {
  name: "status",
  summary: "Show the engine binary, its version, and the project's memory and code index",
  flags: [ROOT_FLAG],
  examples: [
    { description: "Where the engine is and what it stores here", command: "harnesskit engine status" },
    { description: "As JSON", command: "harnesskit engine status --json" },
  ],
  async run(ctx) {
    const { ui } = ctx;
    const c = ui.c;
    const s = await engineStatus(rootOf(ctx));
    if (ui.opts.json) {
      ui.json(s);
      return 0;
    }
    ui.kv([
      ["binary", `${displayPath(s.binary)}${s.version ? c.dim(`  (${s.version})`) : ""}`],
      [
        "memory",
        s.memory.exists
          ? `${displayPath(s.memory.path)}  ${s.memory.items ?? "?"} items, log position ${s.memory.seq ?? "?"}`
          : c.dim("none yet (created on the first write)"),
      ],
      ["code index", s.code_index.exists ? displayPath(s.code_index.path) : c.dim("none yet (built on the first code query)")],
    ]);
    if (s.memory.by_status && Object.keys(s.memory.by_status).length) {
      ui.log(c.dim(`  ${Object.entries(s.memory.by_status).map(([k, n]) => `${k} ${n}`).join(" · ")}`));
    }
    ui.hint("Inspect memory with any SQLite tool, e.g. sqlite3 .harness/memory/memory.db \"select kind, status, text from items limit 20\".");
    return 0;
  },
};

const index: CommandSpec = {
  name: "index",
  summary: "Build or refresh the code index now and print its stats as JSON",
  flags: [ROOT_FLAG],
  examples: [{ description: "Index the repository", command: "harnesskit engine index" }],
  async run(ctx) {
    const bin = await binary();
    const r = spawnSync(bin, ["index", "--root", rootOf(ctx)], { stdio: "inherit" });
    return r.status ?? 1;
  },
};

export const engine: CommandSpec = {
  name: "engine",
  group: "project",
  summary: "The native engine for code context and project memory: MCP server, status, index",
  defaultSubcommand: "status",
  subcommands: [status, mcp, index],
  examples: [
    { description: "Where the engine is and what it stores here", command: "harnesskit engine status" },
    { description: "The MCP server a host starts", command: "harnesskit engine mcp" },
  ],
};
