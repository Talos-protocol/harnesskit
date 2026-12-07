import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRel } from "../../paths.ts";
import { NotBuiltError, type AgentRunner, type CliName, type ConditionId, type Usage } from "../types.ts";

/**
 * Agent kind (b): headless CLI agents.
 *
 *   bare       the CLI alone in the task workspace, with the user's own config,
 *              MCP servers and rules switched off where the CLI allows it.
 *   harnessed  the same CLI with the HarnessKit MCP server configured. The MCP
 *              server is built in a later wave, so this path is a stub that
 *              throws "MCP server not built yet"; `harnessArgs` is the seam.
 *
 * Every run writes the raw event stream (stdout) and stderr into the trial's
 * run dir; those files are the trajectory. Token counts are parsed from the
 * stream where the CLI reports them and are `null` otherwise, never estimated.
 */

export type CliSpec = {
  name: CliName;
  bin: string;
  versionArgs: string[];
  /** Arguments for a bare, non-interactive run. */
  bareArgs(o: { prompt: string; model: string; workspace: string; runDir: string }): string[];
  /** Arguments that add the HarnessKit MCP server (later wave). */
  harnessArgs(o: { workspace: string; runDir: string }): string[];
  /** Usage and final message from the captured stdout. */
  parse(stdout: string): { usage: Usage; final_text: string };
  /** Model id as the CLI expects it (provider prefix dropped). */
  model(m: string): string;
};

const NO_USAGE: Usage = { input_tokens: null, output_tokens: null, cached_input_tokens: null, cost_usd: null };
const dropProvider = (m: string) => (m.includes(":") ? m.slice(m.indexOf(":") + 1) : m);

function jsonLines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      out.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      /* partial line */
    }
  }
  return out;
}

const mcpNotBuilt = (cli: string) => (): string[] => {
  throw new NotBuiltError(`${cli} harnessed: MCP server not built yet (the HarnessKit MCP server lands in a later wave; until then only the bare condition can run)`);
};

export const CLIS: Record<CliName, CliSpec> = {
  codex: {
    name: "codex",
    bin: "codex",
    versionArgs: ["--version"],
    model: dropProvider,
    bareArgs: ({ prompt, model, workspace, runDir }) => [
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--model",
      model,
      "--cd",
      workspace,
      "--output-last-message",
      join(runDir, "last-message.txt"),
      prompt,
    ],
    harnessArgs: mcpNotBuilt("codex"),
    parse(stdout) {
      // codex exec --json: {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens"}}
      let input = 0, output = 0, cached = 0, seen = false;
      let final = "";
      for (const ev of jsonLines(stdout)) {
        const u = ev["usage"] as Record<string, number> | undefined;
        if (ev["type"] === "turn.completed" && u) {
          seen = true;
          input += u["input_tokens"] ?? 0;
          output += u["output_tokens"] ?? 0;
          cached += u["cached_input_tokens"] ?? 0;
        }
        const item = ev["item"] as Record<string, unknown> | undefined;
        if (ev["type"] === "item.completed" && item && (item["type"] === "agent_message" || item["item_type"] === "assistant_message")) final = String(item["text"] ?? final);
      }
      return { usage: seen ? { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cost_usd: null } : NO_USAGE, final_text: final };
    },
  },
  claude: {
    name: "claude",
    bin: "claude",
    versionArgs: ["--version"],
    model: dropProvider,
    bareArgs: ({ prompt, model }) => ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", model, "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "project"],
    harnessArgs: mcpNotBuilt("claude"),
    parse(stdout) {
      // claude -p --output-format stream-json: the last {"type":"result"} carries usage, total_cost_usd and result.
      const res = jsonLines(stdout).filter((e) => e["type"] === "result").at(-1);
      if (!res) return { usage: NO_USAGE, final_text: "" };
      const u = (res["usage"] ?? {}) as Record<string, number>;
      return {
        usage: { input_tokens: u["input_tokens"] ?? null, output_tokens: u["output_tokens"] ?? null, cached_input_tokens: u["cache_read_input_tokens"] ?? null, cost_usd: typeof res["total_cost_usd"] === "number" ? (res["total_cost_usd"] as number) : null },
        final_text: String(res["result"] ?? ""),
      };
    },
  },
  agy: {
    name: "agy",
    bin: "agy",
    versionArgs: ["--version"],
    model: dropProvider,
    // Antigravity's headless mode: `agy -p <prompt>`. Its machine-readable output
    // format is not documented here; stdout is kept verbatim as the trajectory.
    bareArgs: ({ prompt, model }) => ["-p", prompt, "--model", model],
    harnessArgs: mcpNotBuilt("agy"),
    parse(stdout) {
      return { usage: NO_USAGE, final_text: stdout.trim().split("\n").slice(-50).join("\n") };
    },
  },
};

export class CliAgent implements AgentRunner {
  readonly kind = "cli" as const;
  readonly id: string;
  readonly spec: CliSpec;
  private readonly extra: string[];

  constructor(opts: { id: string; cli: CliName; extraArgs?: string[]; bin?: string }) {
    this.id = opts.id;
    this.spec = { ...CLIS[opts.cli], ...(opts.bin ? { bin: opts.bin } : {}) };
    this.extra = opts.extraArgs ?? [];
  }

  async check(condition: ConditionId, _model: string): Promise<void> {
    if (condition === "harnessed") this.spec.harnessArgs({ workspace: "", runDir: "" });
    else if (condition !== "bare") throw new NotBuiltError(`${condition}: ablations apply to HarnessKit components and need the harnessed (MCP) path, which is not built yet`);
    if ((await this.version()) === null) throw new NotBuiltError(`${this.spec.bin} is not installed or not on PATH`);
  }

  async version(): Promise<string | null> {
    const r = spawnSync(this.spec.bin, this.spec.versionArgs, { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim().split("\n")[0]! : null;
  }

  async run(opts: Parameters<AgentRunner["run"]>[0]) {
    mkdirSync(opts.runDir, { recursive: true });
    const model = this.spec.model(opts.model);
    const args = [...this.spec.bareArgs({ prompt: opts.task.prompt, model, workspace: opts.workspace, runDir: opts.runDir }), ...this.extra];
    if (opts.condition === "harnessed") args.push(...this.spec.harnessArgs({ workspace: opts.workspace, runDir: opts.runDir }));
    else if (opts.condition !== "bare") throw new NotBuiltError(`${opts.condition} not supported for CLI agents yet`);
    const started = performance.now();
    const { code, stdout, stderr, timedOut } = await runProcess(this.spec.bin, args, opts.workspace, opts.timeoutMs);
    const outPath = join(opts.runDir, "events.jsonl");
    const errPath = join(opts.runDir, "stderr.txt");
    writeFileSync(outPath, stdout);
    writeFileSync(errPath, stderr);
    writeFileSync(join(opts.runDir, "command.json"), JSON.stringify({ bin: this.spec.bin, args: args.map((a) => (a === opts.task.prompt ? "<task prompt>" : a)), cwd: opts.workspace }, null, 2));
    const parsed = this.spec.parse(stdout);
    return {
      usage: parsed.usage,
      wall_ms: Math.round(performance.now() - started),
      exit: timedOut ? "timeout" : `exit ${code}`,
      ...(code !== 0 ? { error: `${this.spec.bin} exited ${code}${timedOut ? " (timeout)" : ""}: ${stderr.slice(-500)}` } : {}),
      final_text: parsed.final_text,
      trajectory: [repoRel(outPath), repoRel(errPath)],
      gate_events: [],
      agent_version: await this.version(),
    };
  }
}

export function runProcess(bin: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(e), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}
