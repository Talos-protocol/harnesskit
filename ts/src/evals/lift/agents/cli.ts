import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRel } from "../../paths.ts";
import { harnessBinary } from "../../../harness/transport.ts";
import { readJournal } from "../../util.ts";
import { ENGINE_ABLATIONS, NotBuiltError, type AgentRunner, type CliName, type ConditionId, type GateEvent, type HarnessHint, type ModelMix, type ModelUsage, type Usage } from "../types.ts";

/**
 * Agent kind (b): headless CLI agents.
 *
 *   bare       the CLI alone in the task workspace, with the user's own config,
 *              MCP servers and rules switched off where the CLI allows it.
 *   harnessed  the same CLI with the HarnessKit engine as its MCP server
 *              (`harnesskit mcp`, the Rust engine in host mode), as a user's
 *              project gets it from `harnesskit init --agent <cli>`. The prompt adds
 *              one line: call hk_start first, finish with the harness's finish tool.
 *              Check verdicts come from the run's journal in the workspace.
 *              Codex and Claude Code.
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
  /** Arguments that add the HarnessKit MCP server (`server`: the command that starts it); inserted before the prompt. */
  harnessArgs(o: { workspace: string; runDir: string; server: McpServer }): string[];
  /** Put `extra` into `args` (default: just before the prompt, the last argument). */
  insertHarness?(args: string[], extra: string[], prompt: string): string[];
  /** Usage and final message from the captured stdout; `error` when the CLI exited 0 but reported a failed run. */
  parse(stdout: string): { usage: Usage; final_text: string; error?: string };
  /** Model id as the CLI expects it (provider prefix dropped). */
  model(m: string): string;
  /** Arguments for a model mix (placed before the prompt); absent when the CLI cannot mix models. */
  mixArgs?(mix: ModelMix): string[];
};

/** The command that starts a HarnessKit MCP server. */
export type McpServer = { command: string; args: string[] };

/** The Rust engine's preset for a benchmark's harness. */
export const RUST_PRESET: Record<string, string> = { coding: "solve", triage: "locate", research: "answer", data: "analyze" };

/** The one line a user would add with the Rust host engine. */
export function rustHarnessPrompt(prompt: string): string {
  return `${prompt}\n\nUse the HarnessKit tools for this task: call hk_start first (it returns the context it gathered for this task), and finish by calling the harness's finish tool, which checks your result and tells you what to fix.`;
}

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

/** `harnesskit init` in a task workspace, as a user runs it, with the condition's variant. */
/** The ladder's conditions: the fixed ladder (engine-3) and the conductor that learns (engine-4). */
const LADDER_CONDITIONS: readonly string[] = ["ablation:ladder", "ablation:ladder-no-review", "ablation:conductor", "ablation:conductor-cold", "ablation:conductor-warmup"];

/**
 * Where a learning conductor keeps its experience across trials: one store per kind of task under
 * HK_EVAL_EXPERIENCE_DIR (the warm-up and the test round share it). The cold arm keeps each trial's
 * own store, so it decides on priors alone.
 */
export function experienceDir(condition: ConditionId, preset: string, seed = 1): string | undefined {
  const root = process.env["HK_EVAL_EXPERIENCE_DIR"];
  if (!root || !(condition === "ablation:conductor" || condition === "ablation:conductor-warmup")) return undefined;
  // Independent replicates: each seed of the test round learns in its own copy of the warm-up's store.
  if (process.env["HK_EVAL_EXPERIENCE_SEEDED"] === "1" && condition === "ablation:conductor") return join(root, `seed-${seed}`, preset);
  return join(root, preset);
}

export function installProject(workspace: string, cli: CliName, condition: ConditionId, runDir: string, memoryPath?: string): void {
  const bin = harnessBinary();
  const agent = cli === "claude" ? "claude-code" : "codex";
  const args = ["init", "--agent", agent, "--launcher", bin, ...(condition === "ablation:starter-skills" ? ["--starter-skills"] : [])];
  const r = spawnSync(bin, args, { cwd: workspace, encoding: "utf8", env: { ...process.env, HARNESSKIT_LAUNCHER: bin } });
  writeFileSync(join(runDir, "init.txt"), `${bin} ${args.join(" ")}\n${r.stdout}${r.stderr}`);
  if (r.status !== 0) throw new Error(`harnesskit init failed in ${workspace}: ${r.stderr || r.stdout}`);
  if (condition === "ablation:no-shared-memory") {
    const cfg = join(workspace, "harnesskit.toml");
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace(/^mode = "shared".*$/m, 'mode = "run"'));
  }
  if (memoryPath) {
    mkdirSync(memoryPath, { recursive: true });
    const cfg = join(workspace, "harnesskit.toml");
    const text = readFileSync(cfg, "utf8");
    const line = `path = ${JSON.stringify(memoryPath)}`;
    writeFileSync(cfg, /^path = ".harness\/memory".*$/m.test(text) ? text.replace(/^path = ".harness\/memory".*$/m, line) : text.replace(/^mode = "shared".*$/m, (m) => `${m}\n${line}`));
  }
}

/** Gate verdicts from the harness journals in the workspace, in order. */
function gateEvents(workspace: string): GateEvent[] {
  const runs = join(workspace, ".harness", "runs");
  if (!existsSync(runs)) return [];
  const out: GateEvent[] = [];
  for (const id of readdirSync(runs).sort()) {
    const j = join(runs, id, "journal.jsonl");
    if (!existsSync(j)) continue;
    for (const e of readJournal(j)) {
      if (e.type !== "verify.result" || typeof e.data["gate"] !== "string") continue;
      out.push({ phase: String(e.data["phase"] ?? ""), gate: e.data["gate"] as string, blocked: e.data["pass"] !== true });
    }
  }
  return out;
}

/** Claude Code arguments for a model mix. Model names lose their provider prefix ("anthropic:claude-haiku-5-5" → "claude-haiku-5-5"). */
export function claudeMixArgs(mix: ModelMix): string[] {
  const out: string[] = [];
  if (mix.effort) out.push("--effort", mix.effort);
  if (mix.workers && Object.keys(mix.workers).length) {
    const agents: Record<string, Record<string, unknown>> = {};
    for (const [name, w] of Object.entries(mix.workers)) agents[name] = { description: w.description, prompt: w.prompt, model: dropProvider(w.model), ...(w.tools ? { tools: w.tools } : {}) };
    out.push("--agents", JSON.stringify(agents));
  }
  if (mix.advisor) out.push("--settings", JSON.stringify({ advisorModel: dropProvider(mix.advisor) }));
  if (mix.policy) out.push("--append-system-prompt", mix.policy);
  return out;
}

/**
 * Usage from Claude Code's result event. With modelUsage (every model the session used: main,
 * subagents, advisor and Claude Code's own small background calls), totals are summed over models
 * and input counts cache reads and writes, as Codex's input_tokens does; cached_input_tokens is the
 * cache-read share. Without it, the top-level usage (main model only) is used as before.
 */
export function claudeUsage(res: Record<string, unknown>): Usage {
  const cost = typeof res["total_cost_usd"] === "number" ? (res["total_cost_usd"] as number) : null;
  const mu = res["modelUsage"] as Record<string, Record<string, unknown>> | undefined;
  if (mu && Object.keys(mu).length) {
    const by_model: Record<string, ModelUsage> = {};
    let input = 0, output = 0, cached = 0;
    for (const [model, v] of Object.entries(mu)) {
      const n = (k: string) => (typeof v[k] === "number" ? (v[k] as number) : 0);
      const m: ModelUsage = { input_tokens: n("inputTokens"), output_tokens: n("outputTokens"), cache_read_tokens: n("cacheReadInputTokens"), cache_write_tokens: n("cacheCreationInputTokens"), cost_usd: typeof v["costUSD"] === "number" ? (v["costUSD"] as number) : null };
      by_model[model] = m;
      input += m.input_tokens + m.cache_read_tokens + m.cache_write_tokens;
      output += m.output_tokens;
      cached += m.cache_read_tokens;
    }
    return { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cost_usd: cost, by_model, ...subagentStats(res) };
  }
  const u = (res["usage"] ?? {}) as Record<string, number>;
  return { input_tokens: u["input_tokens"] ?? null, output_tokens: u["output_tokens"] ?? null, cached_input_tokens: u["cache_read_input_tokens"] ?? null, cost_usd: cost };
}

function subagentStats(res: Record<string, unknown>): Pick<Usage, "subagents"> {
  const st = res["subagent_stats"] as Record<string, unknown> | undefined;
  if (!st || typeof st["spawned"] !== "number") return {};
  const by = (st["by_type"] ?? {}) as Record<string, unknown>;
  const by_type: Record<string, number> = {};
  for (const [k, v] of Object.entries(by)) if (typeof v === "number") by_type[k] = v;
  return { subagents: { spawned: st["spawned"] as number, failed: typeof st["failed"] === "number" ? (st["failed"] as number) : 0, by_type } };
}

/**
 * Usage from Antigravity's stream-json. The final `result` event carries the session's own tokens
 * (input_tokens includes cache reads; thinking tokens are billed as output); `init.model` names its
 * model. Subagents run as separate conversations whose tokens are not in the session's usage: each
 * finished subagent step points at its transcript (log_uri), whose model steps carry the model id and
 * input (uncached), cache_read and output tokens. Antigravity reports no cost, so cost_usd is null and
 * runs are compared on tokens (per model in by_model).
 */
export function agyParse(stdout: string, readLog: (path: string) => string | null = readLogFile): { usage: Usage; final_text: string; error?: string } {
  const events = jsonLines(stdout);
  const init = events.find((e) => e["event"] === "init")?.["init"] as Record<string, unknown> | undefined;
  const result = events.filter((e) => e["event"] === "result").at(-1)?.["result"] as Record<string, unknown> | undefined;
  if (!result) return { usage: NO_USAGE, final_text: "" };
  const n = (o: Record<string, unknown> | undefined, k: string) => (o && typeof o[k] === "number" ? (o[k] as number) : 0);
  const by_model: Record<string, ModelUsage> = {};
  const add = (model: string, u: Omit<ModelUsage, "cost_usd">) => {
    const m = (by_model[model] ??= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null });
    m.input_tokens += u.input_tokens;
    m.output_tokens += u.output_tokens;
    m.cache_read_tokens += u.cache_read_tokens;
    m.cache_write_tokens += u.cache_write_tokens;
  };
  const ru = result["usage"] as Record<string, unknown> | undefined;
  const main = typeof init?.["model"] === "string" ? (init["model"] as string) : "unknown";
  add(main, { input_tokens: Math.max(0, n(ru, "input_tokens") - n(ru, "cache_read_tokens")), output_tokens: n(ru, "output_tokens") + n(ru, "thinking_tokens"), cache_read_tokens: n(ru, "cache_read_tokens"), cache_write_tokens: 0 });
  // Subagents: one entry per finished subagent step.
  const by_type: Record<string, number> = {};
  let spawned = 0;
  const seen = new Set<string>();
  for (const e of events) {
    const su = e["step_update"] as Record<string, unknown> | undefined;
    if (!su || su["step_type"] !== "subagent" || su["state"] !== "DONE") continue;
    const subs = ((su["subagent_info"] as Record<string, unknown> | undefined)?.["subagents"] ?? []) as Record<string, unknown>[];
    for (const sa of subs) {
      const id = String(sa["conversation_id"] ?? "");
      if (id && seen.has(id)) continue;
      seen.add(id);
      spawned++;
      const t = String(sa["type_name"] ?? "unknown");
      by_type[t] = (by_type[t] ?? 0) + 1;
      const uri = typeof sa["log_uri"] === "string" ? (sa["log_uri"] as string) : "";
      const text = uri.startsWith("file://") ? readLog(decodeURIComponent(uri.slice("file://".length))) : null;
      for (const step of text ? jsonLines(text) : []) {
        if (typeof step["model"] !== "string") continue;
        add(step["model"] as string, { input_tokens: n(step, "input_tokens"), output_tokens: n(step, "output_tokens"), cache_read_tokens: n(step, "cache_read_tokens"), cache_write_tokens: 0 });
      }
    }
  }
  let input = 0, output = 0, cached = 0;
  for (const m of Object.values(by_model)) {
    input += m.input_tokens + m.cache_read_tokens;
    output += m.output_tokens;
    cached += m.cache_read_tokens;
  }
  const status = String(result["status"] ?? "");
  const response = String(result["response"] ?? "");
  const failed = status !== "" && status !== "SUCCESS";
  const why = `agy status ${status}${result["error"] ? `: ${String(result["error"])}` : ""}`;
  return {
    usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cost_usd: null, by_model, subagents: { spawned, failed: 0, by_type } },
    final_text: failed ? `${response}\n[${why}]` : response,
    // Exit 0 with a failed status (quota, interruption): an error, so the runner can tell a provider refusal from a result.
    ...(failed ? { error: why } : {}),
  };
}

function readLogFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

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
    harnessArgs: ({ server }) => [
      // Task workspaces are not trusted Codex projects, so the MCP server comes in as -c overrides
      // and project hooks need the trust bypass. The server runs from this checkout.
      "-c",
      `mcp_servers.harnesskit.command=${JSON.stringify(server.command)}`,
      "-c",
      `mcp_servers.harnesskit.args=${JSON.stringify(server.args)}`,
      "-c",
      "mcp_servers.harnesskit.startup_timeout_sec=60",
      "--dangerously-bypass-hook-trust",
    ],
    parse(stdout) {
      // codex exec --json: {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens"}}
      let input = 0, output = 0, cached = 0, seen = false;
      let final = "";
      let failed: string | undefined;
      for (const ev of jsonLines(stdout)) {
        // A failed turn (usage limit, model error) is reported in the stream, not on stderr.
        if (ev["type"] === "turn.failed") failed = String((ev["error"] as Record<string, unknown> | undefined)?.["message"] ?? "codex turn failed");
        else if (ev["type"] === "error" && typeof ev["message"] === "string" && !failed) failed = ev["message"] as string;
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
      return { usage: seen ? { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cost_usd: null } : NO_USAGE, final_text: final, ...(failed ? { error: failed } : {}) };
    },
  },
  claude: {
    name: "claude",
    bin: "claude",
    versionArgs: ["--version"],
    model: dropProvider,
    bareArgs: ({ prompt, model }) => ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", model, "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "project"],
    // Strict MCP config: the HarnessKit server replaces the empty one, so the user's own servers stay off in
    // both conditions. Hooks come from the workspace's .claude/settings.json (--setting-sources project).
    harnessArgs: ({ server }) => ["--mcp-config", JSON.stringify({ mcpServers: { harnesskit: { type: "stdio", command: server.command, args: server.args } } })],
    insertHarness: (args, extra) => {
      const out = [...args];
      const i = out.indexOf("--mcp-config");
      if (i < 0) return [...out, ...extra];
      out[i + 1] = extra[extra.indexOf("--mcp-config") + 1]!;
      return out;
    },
    mixArgs: (mix) => claudeMixArgs(mix),
    parse(stdout) {
      // claude -p --output-format stream-json: the last {"type":"result"} carries usage, total_cost_usd and result.
      const res = jsonLines(stdout).filter((e) => e["type"] === "result").at(-1);
      if (!res) return { usage: NO_USAGE, final_text: "" };
      // An errored session (a usage limit, an API error) says so in its result event.
      const failed = res["is_error"] === true ? String(res["result"] ?? res["subtype"] ?? "claude session failed") : undefined;
      return { usage: claudeUsage(res), final_text: String(res["result"] ?? ""), ...(failed ? { error: failed } : {}) };
    },
  },
  agy: {
    name: "agy",
    bin: "agy",
    versionArgs: ["--version"],
    model: dropProvider,
    // Antigravity CLI headless mode (docs: antigravity.google/docs/cli/headless): one prompt, NDJSON events,
    // every tool permission auto-approved, no print timeout of its own (the runner's timeout applies). It works
    // in the current directory (the task workspace). The user's global Antigravity config (~/.gemini) still
    // loads in both conditions; there is no flag to switch it off.
    bareArgs: ({ prompt, model }) => ["-p", prompt, "--output-format", "stream-json", "--model", model, "--dangerously-skip-permissions"],
    // Harnessed: installHarness writes .agents/mcp_config.json (the HarnessKit server), .agents/hooks.json,
    // .agents/skills and the AGENTS.md block, all of which agy reads from the workspace. No flag needed.
    harnessArgs: () => [],
    mixArgs: (mix) => (mix.effort ? ["--effort", mix.effort] : []),
    parse: (stdout) => agyParse(stdout),
  },
};

export class CliAgent implements AgentRunner {
  readonly kind = "cli" as const;
  readonly id: string;
  readonly spec: CliSpec;
  private readonly extra: string[];
  private readonly mix: ModelMix | undefined;
  readonly hostEngine: "rust";

  constructor(opts: { id: string; cli: CliName; extraArgs?: string[]; bin?: string; mix?: ModelMix; hostEngine?: string }) {
    if (opts.hostEngine && opts.hostEngine !== "rust") throw new NotBuiltError(`${opts.id}: host_engine "${opts.hostEngine}": the TypeScript harness was retired; the host engine is the Rust engine ("rust")`);
    this.id = opts.id;
    this.spec = { ...CLIS[opts.cli], ...(opts.bin ? { bin: opts.bin } : {}) };
    this.extra = opts.extraArgs ?? [];
    this.mix = opts.mix;
    this.hostEngine = "rust";
  }

  /** The MCP server the harnessed condition starts, and the prompt line that goes with it. */
  harnessFor(o: { workspace: string; runDir: string; task: { id: string; prompt: string }; condition: ConditionId; seed: number; model: string; harness: HarnessHint }): { server: McpServer; prompt: string } {
    const preset = RUST_PRESET[o.harness.name] ?? o.harness.name;
    const taskFile = join(o.runDir, "task.txt");
    writeFileSync(taskFile, o.task.prompt);
    const runId = `lift-${o.task.id}-${o.condition}-s${o.seed}`.replace(/[^\w.-]+/g, "_");
    const memory = o.condition === "ablation:no-shared-memory" ? ["--memory", "run"] : [];
    return { server: { command: harnessBinary(), args: ["mcp", "--harness", preset, "--root", o.workspace, "--task-file", taskFile, "--run-id", runId, "--model", o.model, ...memory] }, prompt: rustHarnessPrompt(o.task.prompt) };
  }

  async check(condition: ConditionId, _model: string): Promise<void> {
    if (condition === "harnessed" || ENGINE_ABLATIONS.includes(condition.slice("ablation:".length) as never)) {
      if (this.spec.name === "agy") throw new NotBuiltError("the Rust host engine is wired for codex and claude, not agy");
      try {
        harnessBinary();
      } catch (e) {
        throw new NotBuiltError(e instanceof Error ? e.message : String(e));
      }
      this.spec.harnessArgs({ workspace: "", runDir: "", server: { command: "", args: [] } });
    }
    else if (condition !== "bare") throw new NotBuiltError(`${condition}: ablations apply to HarnessKit components and need the harnessed (MCP) path, which is not built yet`);
    if (this.mix && !this.spec.mixArgs) throw new NotBuiltError(`${this.spec.name}: model mixes are built for Claude Code and Antigravity only`);
    if ((await this.version()) === null) throw new NotBuiltError(`${this.spec.bin} is not installed or not on PATH`);
  }

  /** The model ladder: `harnesskit run --agent claude-code` in the prepared workspace, starting at the trial's model. */
  private async runLadder(opts: Parameters<AgentRunner["run"]>[0], model: string) {
    const bin = harnessBinary();
    const preset = RUST_PRESET[opts.harness!.name] ?? opts.harness!.name;
    const taskFile = join(opts.runDir, "task.txt");
    writeFileSync(taskFile, opts.task.prompt);
    const id = `ladder-${opts.task.id}-${opts.condition.slice(9)}-s${opts.seed}`.replace(/[^\w.-]+/g, "_");
    const tiers = [model, "claude-sonnet-5-5", "claude-opus-5-5"].filter((m, i, a) => a.indexOf(m) === i).map((m) => `${m}@${this.mix?.effort ?? "medium"}`);
    const verifier = opts.condition === "ablation:ladder-no-review" ? "none" : `claude-sonnet-5-5@${this.mix?.effort ?? "medium"}`;
    const args = ["run", "--agent", "claude-code", "--harness", preset, "--task-file", taskFile, "--run-id", id, "--ladder", tiers.join(","), "--verifier", verifier];
    // Engine-3's fixed ladder: no learning, no routing. The conductor routes and learns; the warm-up
    // audits more of what it accepts, to calibrate its checks faster.
    if (opts.condition === "ablation:ladder" || opts.condition === "ablation:ladder-no-review") args.push("--no-route", "--no-learn");
    else args.push("--audit", opts.condition === "ablation:conductor-warmup" ? "0.3" : "0.1");
    const env = { ...process.env, HARNESSKIT_CLAUDE: this.spec.bin, HARNESSKIT_CLAUDE_ARGS: JSON.stringify(this.extra) };
    delete (env as Record<string, string | undefined>)["HK_ESCALATED"];
    const started = performance.now();
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(bin, args, { cwd: opts.workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs * 3);
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("close", (code) => (clearTimeout(timer), resolve({ code, stdout, stderr })));
    });
    writeFileSync(join(opts.runDir, "ladder.json"), r.stdout);
    writeFileSync(join(opts.runDir, "stderr.txt"), r.stderr);
    let rec: Record<string, any> = {};
    try {
      rec = JSON.parse(r.stdout) as Record<string, any>;
    } catch {
      /* the ladder failed before writing its record */
    }
    const attempts = (rec["attempts"] ?? []) as Record<string, any>[];
    const last = attempts.at(-1);
    const refused = attempts.some((a) => a["session"]?.["refused"]);
    return {
      usage: ladderUsage(rec),
      wall_ms: Math.round(performance.now() - started),
      exit: `exit ${r.code}`,
      ...(r.code !== 0 || !last ? { error: `harnesskit ladder exited ${r.code}: ${r.stderr.slice(-500)}` } : refused ? { error: "usage limit reached" } : {}),
      final_text: String(last?.["session"]?.["final_text"] ?? ""),
      trajectory: [repoRel(join(opts.runDir, "ladder.json"))],
      gate_events: gateEvents(opts.workspace),
      agent_version: await this.version(),
    };
  }

  async version(): Promise<string | null> {
    const r = spawnSync(this.spec.bin, this.spec.versionArgs, { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim().split("\n")[0]! : null;
  }

  async run(opts: Parameters<AgentRunner["run"]>[0]) {
    mkdirSync(opts.runDir, { recursive: true });
    const model = this.spec.model(opts.model);
    const harnessed = opts.condition === "harnessed" || (opts.condition.startsWith("ablation:") && ENGINE_ABLATIONS.includes(opts.condition.slice("ablation:".length) as never));
    if (!harnessed && opts.condition !== "bare") throw new NotBuiltError(`${opts.condition} not supported for CLI agents`);
    if (harnessed && !opts.harness) throw new NotBuiltError(`harnessed: the benchmark names no harness for its tasks (Benchmark.harnessFor)`);
    mkdirSync(opts.runDir, { recursive: true });
    const h = harnessed ? this.harnessFor({ workspace: opts.workspace, runDir: opts.runDir, task: opts.task, condition: opts.condition, seed: opts.seed, model: opts.model, harness: opts.harness! }) : undefined;
    const prompt = h ? h.prompt : opts.task.prompt;
    const args = [...this.spec.bareArgs({ prompt, model, workspace: opts.workspace, runDir: opts.runDir }), ...this.extra];
    // The mix goes in before the prompt in both conditions, so bare and harnessed differ only by HarnessKit.
    if (this.mix) args.splice(args.indexOf(prompt), 0, ...this.spec.mixArgs!(this.mix));
    if (harnessed) {
      // The project as `harnesskit init --agent <cli>` sets it up for a user: config, native hooks
      // (policy, claims, memory at session start and on each prompt), shared memory, skills.
      installProject(opts.workspace, this.spec.name, opts.condition, opts.runDir, experienceDir(opts.condition, RUST_PRESET[opts.harness!.name] ?? opts.harness!.name, opts.seed));
      const extra = this.spec.harnessArgs({ workspace: opts.workspace, runDir: opts.runDir, server: h!.server });
      if (this.spec.insertHarness) args.splice(0, args.length, ...this.spec.insertHarness(args, extra, prompt));
      // Default: options go before the prompt, which is the last argument.
      else args.splice(args.lastIndexOf(prompt), 0, ...extra);
    }
    if (LADDER_CONDITIONS.includes(opts.condition)) return this.runLadder(opts, model);
    const started = performance.now();
    const { code, stdout, stderr, timedOut } = await runProcess(this.spec.bin, args, opts.workspace, opts.timeoutMs);
    // The Rust engine lands an unreported result when the agent's session ends; give the server a moment to write it.
    if (harnessed) await waitForResult(opts.workspace, 5_000);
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
      // The stream's own failure message says why (a usage limit, a model error); stderr is often unrelated noise.
      ...(code !== 0 ? { error: `${this.spec.bin} exited ${code}${timedOut ? " (timeout)" : ""}: ${parsed.error ?? stderr.slice(-500)}` } : parsed.error ? { error: parsed.error } : {}),
      final_text: parsed.final_text,
      trajectory: [repoRel(outPath), repoRel(errPath)],
      gate_events: harnessed ? gateEvents(opts.workspace) : [],
      agent_version: await this.version(),
    };
  }
}

/** The ladder's record as a trial's usage: cost and tokens summed over every session and review. */
export function ladderUsage(rec: Record<string, any>): Usage {
  const by: Record<string, ModelUsage> = {};
  for (const [m, c] of Object.entries((rec["by_model"] ?? {}) as Record<string, number>)) by[m] = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: c };
  let tokens = 0;
  for (const a of (rec["attempts"] ?? []) as Record<string, any>[]) tokens += Number(a["session"]?.["tokens"] ?? 0) + Number(a["review"]?.["session"]?.["tokens"] ?? 0);
  return { input_tokens: tokens, output_tokens: 0, cached_input_tokens: null, cost_usd: typeof rec["cost_usd"] === "number" ? rec["cost_usd"] : null, by_model: by };
}

async function waitForResult(workspace: string, ms: number): Promise<void> {
  const runs = join(workspace, ".harness", "runs");
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(runs) && readdirSync(runs).some((r) => existsSync(join(runs, r, "result.json")))) return;
    await new Promise((r) => setTimeout(r, 100));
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
