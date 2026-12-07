import { resolve } from "node:path";
import type { CommandContext, CommandSpec } from "../lib/command.ts";
import type { ServeConfig } from "../../../ts/src/serve/index.ts";
import { loadConfig } from "../lib/config.ts";
import { CliError, EXIT, usageError } from "../lib/errors.ts";
import { cliVersion } from "../lib/paths.ts";
import { str, bool } from "./shared.ts";

/**
 * Host mode (doc 14 §3, doc 16 §3.9): `serve` is the MCP server a host
 * starts, `hook pre-tool` is the pre-tool hook a host runs. The ts/ modules
 * are loaded on demand so `hook` stays quick: hosts run it on every tool call.
 */

export const HOOK_HOST_CHOICES = ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"] as const;

export const serve: CommandSpec = {
  name: "serve",
  group: "runs",
  summary: "Run the HarnessKit MCP server (stdio or Streamable HTTP)",
  description: [
    "The MCP server agent hosts start (written into their config by `init --agent`).",
    "Tools: hk_open, hk_status, hk_call_tool, hk_submit, hk_verify, hk_finish, over the",
    "harness kernel's durable sessions in <root>/.harness/runs/. A restarted server reopens",
    "runs by run id. stdio is the default. --http binds to 127.0.0.1; any other --host needs",
    "a bearer token in HARNESSKIT_MCP_TOKEN, and a set token is required on every request.",
  ].join("\n"),
  flags: [
    { name: "stdio", type: "boolean", description: "Serve over stdin/stdout (default)." },
    { name: "http", type: "string", valueName: "port", description: "Serve Streamable HTTP on this port at /mcp (0 picks a free port)." },
    { name: "host", type: "string", valueName: "addr", description: "HTTP bind address. Anything but loopback needs HARNESSKIT_MCP_TOKEN.", default: "127.0.0.1" },
    { name: "root", type: "string", valueName: "dir", description: "Repository the runs belong to (default: the working directory)." },
  ],
  examples: [
    { description: "What a host's MCP entry runs", command: "harnesskit serve --stdio" },
    { description: "Local HTTP endpoint", command: "harnesskit serve --http 8765" },
    { description: "Reachable from other machines (token required)", command: "HARNESSKIT_MCP_TOKEN=$(openssl rand -hex 32) harnesskit serve --http 8765 --host 0.0.0.0" },
  ],
  run: runServe,
};

/**
 * What serve's resource factories read from harnesskit.json (models,
 * openaiCompatible, github.repo, search.order), validated by the CLI's schema.
 * No file: no config, so the server reads its own default on each open.
 * An invalid file is not passed on: the warning says why, and the server
 * falls back to reading what it can.
 */
export function serveConfig(root: string): { config?: ServeConfig; warning?: string } {
  let loaded;
  try {
    loaded = loadConfig(root);
  } catch (err) {
    return { warning: err instanceof Error ? err.message : String(err) };
  }
  if (!loaded) return {};
  const c = loaded.config;
  return {
    config: {
      models: { ...c.models },
      ...(c.openaiCompatible ? { openaiCompatible: c.openaiCompatible as ServeConfig["openaiCompatible"] } : {}),
      ...(c.github?.repo ? { github: { repo: c.github.repo } } : {}),
      ...(c.search?.order ? { search: { order: [...c.search.order] } } : {}),
    },
  };
}

async function runServe(ctx: CommandContext): Promise<number> {
  const http = str(ctx, "http");
  if (http !== undefined && bool(ctx, "stdio")) throw usageError("Pick one transport: --stdio or --http <port>.");
  const raw = str(ctx, "root");
  // A host that does not expand `${CLAUDE_PROJECT_DIR:-.}` / `${workspaceFolder}` passes it through literally: fall back to the cwd.
  const root = raw && !raw.includes("${") ? resolve(ctx.cwd, raw) : ctx.cwd;
  const serveMod = await import("../../../ts/src/serve/index.ts");
  const version = cliVersion();
  const { config, warning } = serveConfig(root);
  if (warning) process.stderr.write(`harnesskit serve: ${warning}\n`);
  const settings = config ? { config } : {};
  if (http === undefined) {
    await serveMod.serveStdio({ root, version, ...settings });
    return EXIT.OK;
  }
  const port = Number(http);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw usageError(`--http ${http} is not a port number.`);
  let handle;
  try {
    handle = await serveMod.serveHttp({ root, port, host: str(ctx, "host") ?? "127.0.0.1", version, ...settings });
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), { hint: `export ${serveMod.TOKEN_ENV}=<a long random string>, or drop --host.` });
  }
  process.stderr.write(`harnesskit MCP server listening on ${handle.url} (root ${root})\n`);
  await new Promise<void>((done) => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await handle.close();
  return EXIT.OK;
}

const preTool: CommandSpec = {
  name: "pre-tool",
  summary: "Judge a host's tool call against the active run's guards",
  description: [
    "Reads the host's pre-tool hook payload on stdin, finds the active run from .harness/active.json,",
    "and answers in the host's own format: allow (exit 0, no output) or deny (Claude Code JSON",
    "permissionDecision, Codex exit 2, Cursor {permission}, Copilot {permissionDecision},",
    "Antigravity {decision}, Devin {decision: block} + exit 2). Nothing is run or journaled.",
    "No active run: no decision. If the hook itself fails it warns and lets the call through.",
  ].join("\n"),
  flags: [{ name: "host", type: "string", valueName: "id", description: "Which host's payload and answer format.", choices: HOOK_HOST_CHOICES }],
  examples: [
    { description: "Claude Code (.claude/settings.json PreToolUse)", command: "harnesskit hook pre-tool --host claude-code" },
    { description: "Try it by hand", command: `echo '{"tool_name":"Edit","tool_input":{"file_path":"test/a.test.js"}}' | harnesskit hook pre-tool --host claude-code` },
  ],
  run: runPreTool,
};

async function runPreTool(ctx: CommandContext): Promise<number> {
  const host = str(ctx, "host");
  if (!host) throw usageError("--host is required.", `One of: ${HOOK_HOST_CHOICES.join(", ")}.`);
  const stdin = await readStdin();
  const { preToolHook } = await import("../../../ts/src/serve/index.ts");
  const r = await preToolHook(host, stdin, { cwd: ctx.cwd });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.exitCode;
}

export const hook: CommandSpec = {
  name: "hook",
  group: "runs",
  summary: "Hooks that agent hosts run (pre-tool guard)",
  subcommands: [preTool],
  examples: preTool.examples ?? [],
};

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}
