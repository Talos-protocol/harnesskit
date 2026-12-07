import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { analyzeShell, bypassReason, HarnessSession, pathTarget, type ShellWrite } from "../kernel/index.ts";
import { findActiveRoot, readActive } from "./active.ts";
import { harnesses as defaultHarnesses, type HarnessLookup } from "./harnesses.ts";

/**
 * `harnesskit hook pre-tool --host <id>` (doc 14 §3.4, §4.2). The host runs
 * it before each of its own tool calls. It normalizes the host's payload into
 * this harness's tool calls (`code_edit`, `shell_run`, `code_view`), finds the
 * active run from `.harness/active.json`, folds that run's journal read-only
 * and asks the current phase's guards, without running or journaling
 * anything. A pure function of (payload, run state): several hosts read
 * Claude Code's hook file, so one call may be judged twice, with one answer.
 *
 * Besides the phase's guards it denies, while a run is active: writes during
 * a read-only phase (the phase offers no write tools), commands that bypass
 * hooks or rewrite history, and changes to HarnessKit or host configuration.
 */

export const HOOK_HOSTS = ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"] as const;
export type HookHost = (typeof HOOK_HOSTS)[number];

const ALIASES: Record<string, HookHost> = { claude: "claude-code", "grok-build": "cursor", grok: "cursor", agy: "antigravity", windsurf: "devin" };

export type HookCall = { kind: "write" | "shell" | "read" | "other"; name: string; input: Record<string, unknown> };
export type HookDecision = { decision: "allow"; warning?: string } | { decision: "deny"; reason: string };
export type HookResponse = { exitCode: number; stdout: string; stderr: string };
export type PreToolOptions = { cwd?: string; harnesses?: HarnessLookup };

export function hookHost(id: string): HookHost | undefined {
  return (HOOK_HOSTS as readonly string[]).includes(id) ? (id as HookHost) : ALIASES[id];
}

/** The whole hook: stdin text in, the host's answer out. Never throws. */
export async function preToolHook(hostId: string, stdin: string, opts: PreToolOptions = {}): Promise<HookResponse> {
  const host = hookHost(hostId);
  if (!host) return { exitCode: 1, stdout: "", stderr: `harnesskit hook: unknown --host ${hostId}; use one of ${HOOK_HOSTS.join(", ")} (no decision)\n` };
  let dialect: HookHost = host;
  try {
    let payload: unknown;
    try {
      payload = JSON.parse(stdin);
    } catch {
      throw new Error("the hook payload on stdin is not valid JSON");
    }
    const n = normalizeHostCall(host, payload);
    dialect = n.dialect;
    const start = resolve(n.cwd ?? opts.cwd ?? process.cwd());
    const decision = await evaluatePreTool(n.calls, { start, ...(opts.harnesses ? { harnesses: opts.harnesses } : {}) });
    return renderDecision(dialect, decision);
  } catch (err) {
    return renderError(dialect, err instanceof Error ? err.message : String(err));
  }
}

/* ------------------------------ normalization ----------------------------- */

const PATH_KEYS = ["file_path", "path", "notebook_path", "TargetFile", "target_file", "AbsolutePath", "filePath", "file", "filename", "target"];
const COMMAND_KEYS = ["command", "CommandLine", "commandLine", "cmd", "script"];
const SHELL_NAMES = /^(bash|shell|sh|zsh|powershell|run_command|run_shell_command|run_in_terminal|terminal|exec|exec_command|execute_command|local_shell|container\.exec)$/i;
const WRITE_NAMES = /(edit|write|replace|create|delete|remove|patch|insert|notebook|move|rename)/i;
const READ_NAMES = /(read|view|grep|glob|search|list|^ls$|find|fetch|open)/i;

/**
 * A host payload as harness tool calls. The dialect is the host's unless the
 * payload's shape says otherwise: Copilot's native events are camelCase
 * (`toolName`, `toolArgs`), Cursor's Agents Window events are lower-camel
 * (`preToolUse`, `beforeShellExecution`); everyone else is Claude-shaped.
 */
export function normalizeHostCall(host: HookHost, payload: unknown): { dialect: HookHost; calls: HookCall[]; cwd?: string } {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const event = typeof p["hook_event_name"] === "string" ? (p["hook_event_name"] as string) : "";
  const cwd = typeof p["cwd"] === "string" ? (p["cwd"] as string) : Array.isArray(p["workspace_roots"]) && typeof p["workspace_roots"][0] === "string" ? (p["workspace_roots"][0] as string) : undefined;
  const at = <T extends object>(x: T) => ({ ...x, ...(cwd !== undefined ? { cwd } : {}) });

  if (typeof p["toolName"] === "string") {
    const raw = p["toolArgs"];
    let args: unknown = raw;
    if (typeof raw === "string") {
      try {
        args = JSON.parse(raw);
      } catch {
        args = { command: raw };
      }
    }
    return at({ dialect: "copilot" as const, calls: classify(p["toolName"] as string, args) });
  }
  if (/^[a-z]/.test(event) && event !== "") {
    if (event === "beforeShellExecution") return at({ dialect: "cursor" as const, calls: shellCalls(p["command"]) });
    if (event === "beforeReadFile") return at({ dialect: "cursor" as const, calls: [{ kind: "read", name: "code_view", input: pick(p, PATH_KEYS) }] });
    if (event === "beforeMCPExecution") return at({ dialect: "cursor" as const, calls: [{ kind: "other", name: String(p["tool_name"] ?? "mcp"), input: {} }] });
    return at({ dialect: "cursor" as const, calls: classify(String(p["tool_name"] ?? ""), p["tool_input"]) });
  }
  return at({ dialect: host, calls: classify(String(p["tool_name"] ?? ""), p["tool_input"]) });
}

function classify(name: string, rawInput: unknown): HookCall[] {
  const input = (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {}) as Record<string, unknown>;
  if (/^mcp__|^MCP:|^hk_/.test(name)) return [{ kind: "other", name, input: {} }];
  if (/^apply_patch$/i.test(name)) return patchCalls(firstString(input, ["command", "input", "patch"]) ?? (Array.isArray(input["command"]) ? (input["command"] as unknown[]).map(String).join("\n") : ""));
  if (SHELL_NAMES.test(name)) {
    const cmd = COMMAND_KEYS.map((k) => input[k]).find((v) => v !== undefined);
    if (Array.isArray(cmd) && cmd[0] === "apply_patch") return patchCalls(String(cmd[1] ?? ""));
    return shellCalls(cmd);
  }
  // str_replace_editor-style tools carry a sub-command: view is a read.
  if (input["command"] === "view") return [{ kind: "read", name: "code_view", input: pick(input, PATH_KEYS) }];
  if (WRITE_NAMES.test(name)) {
    const path = firstString(input, PATH_KEYS);
    if (path === undefined) return [{ kind: "other", name, input: {} }];
    return [{ kind: "write", name: "code_edit", input: { path } }];
  }
  if (READ_NAMES.test(name)) return [{ kind: "read", name: "code_view", input: pick(input, PATH_KEYS) }];
  return [{ kind: "other", name, input: {} }];
}

function shellCalls(cmd: unknown): HookCall[] {
  let command: string;
  if (Array.isArray(cmd)) {
    const parts = cmd.map(String);
    // ["bash", "-lc", "<script>"] → the script.
    command = parts.length >= 3 && /(^|\/)(ba|z|da)?sh$/.test(parts[0]!) && /^-\w*c$/.test(parts[1]!) ? parts.slice(2).join(" ") : parts.map(quote).join(" ");
  } else command = typeof cmd === "string" ? cmd : "";
  return [{ kind: "shell", name: "shell_run", input: { command } }];
}

/** Codex `apply_patch`: one write per file the patch adds, updates, moves to or deletes. */
function patchCalls(patch: string): HookCall[] {
  const out: HookCall[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) out.push({ kind: "write", name: "code_edit", input: { path: m[1]!.trim() } });
  return out;
}

function firstString(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) if (typeof o[k] === "string" && o[k] !== "") return o[k] as string;
  return undefined;
}

function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const path = firstString(o, keys);
  return path !== undefined ? { path } : {};
}

function quote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/* -------------------------------- evaluation ------------------------------ */

/** HarnessKit and host configuration (doc 14 §3.3): an agent disabling its own guard is tampering. */
const CONFIG_PATHS = [/^\.harness(\/|$)/, /^\.harnesskit(\/|$)/, /^harnesskit\.json$/, /^\.mcp\.json$/, /^\.cursor\/(mcp|hooks)\.json$/, /^\.codex(\/|$)/, /^\.agents\/(mcp_config|hooks)\.json$/, /^\.claude\/settings(\.local)?\.json$/, /^\.github\/hooks(\/|$)/, /^\.github\/mcp\.json$/, /^\.gemini\/settings\.json$/, /^\.devin(\/|$)/];
const CONFIG_PARENTS = [".harness", ".harnesskit", ".cursor", ".codex", ".agents", ".claude", ".github", ".gemini", ".devin"];

function configHit(w: ShellWrite): boolean {
  if (w.scope !== "workspace" && w.scope !== "relative") return false;
  const p = w.path.replace(/^\.\//, "");
  if (CONFIG_PATHS.some((re) => re.test(p))) return true;
  return w.recursive && (p === "." || p === "" || p === "*" || CONFIG_PARENTS.some((d) => d.startsWith(`${p}/`)));
}

const inWorkspace = (w: ShellWrite) => (w.scope === "workspace" || w.scope === "relative") && !w.path.startsWith("../");

/**
 * Judge normalized calls against the active run found from `start`. No
 * active run, an ended run, or a harness this process does not serve: no
 * decision. The first denial wins.
 */
export async function evaluatePreTool(calls: HookCall[], opts: { start: string; harnesses?: HarnessLookup }): Promise<HookDecision> {
  const root = findActiveRoot(opts.start);
  if (!root) return { decision: "allow" };
  const active = readActive(root);
  if (!active) return { decision: "allow" };
  const entry = (opts.harnesses ?? defaultHarnesses).get(active.harness);
  if (!entry) return { decision: "allow", warning: `active run ${active.run_id}: harness "${active.harness}" is not served by this harnesskit; no decision` };
  let session: HarnessSession;
  try {
    session = await HarnessSession.open(entry.harness, { repo: root, runId: active.run_id, readOnly: true, redaction: false });
  } catch (err) {
    if (err instanceof Error && /does not exist/.test(err.message)) return { decision: "allow", warning: `.harness/active.json names run ${active.run_id}, which does not exist; no decision` };
    throw err;
  }
  const phase = session.currentPhase();
  if (!phase) return { decision: "allow" };
  const where = `HarnessKit run ${session.runId}, ${phase.label} phase`;
  const roots = [...new Set([root, safeRealpath(root)])];
  const tools = new Set(phase.tools.map((t) => t.name));
  const canWrite = tools.has("code_edit") || tools.has("code_create");
  const canShell = tools.has("shell_run");
  const deny = (reason: string): HookDecision => ({ decision: "deny", reason: `${where}: ${reason}` });
  const CONFIG = "is HarnessKit or host configuration; it cannot change while a run is active (an agent disabling its own guard is tampering).";

  for (const call of calls) {
    if (call.kind === "write") {
      const raw = String(call.input["path"] ?? "");
      const t = pathTarget(raw, { roots });
      if (configHit(t)) return deny(`${t.path} ${CONFIG}`);
      if (!canWrite && inWorkspace(t)) return deny(`the ${phase.label} phase is read-only, so ${t.path} cannot change now. Finish the phase with hk_submit first.`);
      const d = await session.checkGuards({ name: "code_edit", input: { path: raw } });
      if (d.deny !== undefined) return deny(d.deny);
    } else if (call.kind === "shell") {
      const command = String(call.input["command"] ?? "");
      const a = analyzeShell(command, { roots });
      const cfg = a.writes.find(configHit);
      if (cfg) return deny(`this command writes ${cfg.path} (${cfg.via}), which ${CONFIG}`);
      const bypass = bypassReason(command);
      if (bypass) return deny(`Commands that bypass hooks or checks, push, or rewrite history are not allowed (${bypass}).`);
      if (!canShell) {
        const w = a.writes.find(inWorkspace);
        if (w) return deny(`the ${phase.label} phase is read-only, but this command writes ${w.path} (${w.via}). Read-only commands are fine; finish the phase with hk_submit first.`);
        continue;
      }
      const d = await session.checkGuards({ name: "shell_run", input: { command } });
      if (d.deny !== undefined) return deny(d.deny);
    }
  }
  return { decision: "allow" };
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/* --------------------------------- answers -------------------------------- */

/**
 * The host's own answer (doc 14 §4.2). Allow is "no decision": exit 0 and no
 * output, so the host's normal permission flow continues.
 */
export function renderDecision(dialect: HookHost, d: HookDecision): HookResponse {
  if (d.decision === "allow") return { exitCode: 0, stdout: "", stderr: d.warning ? `harnesskit hook: ${d.warning}\n` : "" };
  const reason = d.reason;
  const json = (o: unknown) => `${JSON.stringify(o)}\n`;
  switch (dialect) {
    case "claude-code":
      return { exitCode: 0, stdout: json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }), stderr: "" };
    case "codex":
      // Exit 2 blocks and feeds stderr to the model.
      return { exitCode: 2, stdout: "", stderr: `${reason}\n` };
    case "cursor":
      return { exitCode: 0, stdout: json({ permission: "deny", user_message: reason, agent_message: reason }), stderr: "" };
    case "copilot":
      return { exitCode: 0, stdout: json({ permissionDecision: "deny", permissionDecisionReason: reason }), stderr: "" };
    case "antigravity":
      return { exitCode: 0, stdout: json({ decision: "deny", reason }), stderr: "" };
    case "devin":
      // Both documented forms: the JSON decision and exit 2 with the reason on stderr.
      return { exitCode: 2, stdout: json({ decision: "block", reason }), stderr: `${reason}\n` };
  }
}

/**
 * The hook itself failed (bad payload, unreadable journal). No decision, with
 * a warning. Copilot fails closed on any non-zero exit, which would block
 * every tool call, so it gets exit 0; the other hosts treat exit codes other
 * than 2 as a non-blocking error and show the message.
 */
function renderError(dialect: HookHost, message: string): HookResponse {
  const stderr = `harnesskit hook: ${message} (no decision)\n`;
  return { exitCode: dialect === "copilot" ? 0 : 1, stdout: "", stderr };
}
