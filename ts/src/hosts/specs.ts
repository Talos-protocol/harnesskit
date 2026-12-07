import { join } from "node:path";

/**
 * Per-host integration facts (doc 14 §4, §5.3; verified 2026-12-07): where
 * each host reads its project MCP config, its pre-tool hook and its skills.
 * Host ids are `init --agent` ids and `hook pre-tool --host` ids.
 */

export const HOST_IDS = ["claude-code", "codex", "cursor", "copilot", "antigravity", "devin"] as const;
export type HostId = (typeof HOST_IDS)[number];

const ALIASES: Record<string, HostId> = { claude: "claude-code", "grok-build": "cursor", grok: "cursor", agy: "antigravity", windsurf: "devin", "github-copilot": "copilot" };

export function hostId(name: string): HostId | undefined {
  return (HOST_IDS as readonly string[]).includes(name) ? (name as HostId) : ALIASES[name];
}

/** How `harnesskit` is started: `npx --no-install harnesskit`, `npx -y harnesskit@x.y.z`, or a path. */
export type Launcher = { command: string; args: string[] };

/** Where a host reads skills: `.agents/skills/` or Claude Code's `.claude/skills/` (doc 14 §4.3: two copies cover every target). */
export type SkillTarget = "agents" | "claude-code";
export const SKILL_ROOTS: Record<SkillTarget, string> = { agents: join(".agents", "skills"), "claude-code": join(".claude", "skills") };

export type JsonHooks = {
  file: string;
  /** Insert or update HarnessKit's hook entries in the parsed file. */
  add(doc: Record<string, unknown>, command: string): void;
  /** Remove them (and containers left empty). */
  remove(doc: Record<string, unknown>): void;
};

export type HostSpec = {
  id: HostId;
  label: string;
  detect: { binaries: string[]; homes: (home: string, env: Record<string, string | undefined>) => string[]; project: string[]; apps: string[] };
  mcp: { file: string; format: "json" | "toml"; entry: (l: Launcher) => Record<string, unknown> };
  hooks: JsonHooks;
  skills: SkillTarget;
  notes: string[];
};

/* ------------------------------ hook helpers ------------------------------ */

/** HarnessKit's own hook entries, whatever launcher wrote them (`npx harnesskit`, `node /path/cli/src/index.ts`, …). */
export const isOurs = (e: unknown): boolean => / hook pre-tool --host [a-z-]+/.test(JSON.stringify(e));

function obj(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = parent[key];
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  const o: Record<string, unknown> = {};
  parent[key] = o;
  return o;
}

/** Put `entry` into the list at `path`, replacing an existing HarnessKit entry in place. */
export function upsertEntry(doc: Record<string, unknown>, path: string[], entry: unknown): void {
  let o = doc;
  for (const k of path.slice(0, -1)) o = obj(o, k);
  const key = path.at(-1)!;
  const out: unknown[] = [];
  let placed = false;
  for (const e of Array.isArray(o[key]) ? (o[key] as unknown[]) : []) {
    if (!isOurs(e)) out.push(e);
    else if (!placed) {
      out.push(entry);
      placed = true;
    }
  }
  if (!placed) out.push(entry);
  o[key] = out;
}

/** Drop HarnessKit entries from the list at `path`, and containers left empty along it. */
export function removeEntries(doc: Record<string, unknown>, path: string[]): void {
  const chain: Array<Record<string, unknown>> = [doc];
  for (const k of path.slice(0, -1)) {
    const v = chain.at(-1)![k];
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    chain.push(v as Record<string, unknown>);
  }
  const key = path.at(-1)!;
  const parent = chain.at(-1)!;
  if (!Array.isArray(parent[key])) return;
  const kept = (parent[key] as unknown[]).filter((e) => !isOurs(e));
  if (kept.length) parent[key] = kept;
  else delete parent[key];
  for (let i = chain.length - 1; i > 0; i--) if (Object.keys(chain[i]!).length === 0) delete chain[i - 1]![path[i - 1]!];
}

/** Claude-style hooks (event → matcher → command), used by Claude Code, Codex and Devin. */
function claudeStyle(file: string, matcher: string): JsonHooks {
  return {
    file,
    add: (doc, command) => upsertEntry(doc, ["hooks", "PreToolUse"], { matcher, hooks: [{ type: "command", command, timeout: 10 }] }),
    remove: (doc) => removeEntries(doc, ["hooks", "PreToolUse"]),
  };
}

const stdioEntry = (extra: string[] = []) => (l: Launcher) => ({ command: l.command, args: [...l.args, "serve", "--stdio", ...extra] });

/* --------------------------------- hosts ---------------------------------- */

export const HOSTS: Record<HostId, HostSpec> = {
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    detect: { binaries: ["claude"], homes: (h) => [join(h, ".claude")], project: [".claude", "CLAUDE.md", ".mcp.json"], apps: [] },
    mcp: { file: ".mcp.json", format: "json", entry: stdioEntry(["--root", "${CLAUDE_PROJECT_DIR:-.}"]) },
    hooks: claudeStyle(join(".claude", "settings.json"), "Edit|Write|MultiEdit|NotebookEdit|Bash"),
    skills: "claude-code",
    notes: ["Claude Code: approve the project's .mcp.json server when asked (or run /mcp)."],
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    detect: { binaries: ["codex"], homes: (h, env) => [env["CODEX_HOME"] || join(h, ".codex")], project: [".codex"], apps: [] },
    mcp: { file: join(".codex", "config.toml"), format: "toml", entry: stdioEntry() },
    hooks: claudeStyle(join(".codex", "hooks.json"), "Bash|apply_patch|Edit|Write"),
    skills: "agents",
    notes: ["Codex: .codex/config.toml and .codex/hooks.json load only for trusted projects. Trust this project, then review the hook with /hooks."],
  },
  cursor: {
    id: "cursor",
    label: "Cursor / Grok Build",
    detect: { binaries: ["cursor", "cursor-agent", "grok"], homes: (h) => [join(h, ".cursor"), join(h, ".grok")], project: [".cursor", ".grok"], apps: ["Cursor.app", "Grok Build.app"] },
    mcp: { file: join(".cursor", "mcp.json"), format: "json", entry: stdioEntry(["--root", "${workspaceFolder}"]) },
    hooks: {
      file: join(".cursor", "hooks.json"),
      add(doc, command) {
        if (doc["version"] === undefined) doc["version"] = 1;
        upsertEntry(doc, ["hooks", "preToolUse"], { command });
        upsertEntry(doc, ["hooks", "beforeShellExecution"], { command });
      },
      remove(doc) {
        removeEntries(doc, ["hooks", "preToolUse"]);
        removeEntries(doc, ["hooks", "beforeShellExecution"]);
      },
    },
    skills: "agents",
    notes: ["Cursor / Grok Build: pre-edit blocking through preToolUse is unverified (doc 14 §11); shell commands are also checked by beforeShellExecution."],
  },
  copilot: {
    id: "copilot",
    label: "GitHub Copilot",
    detect: { binaries: ["copilot"], homes: (h) => [join(h, ".copilot")], project: [join(".github", "copilot-instructions.md"), join(".github", "mcp.json"), join(".github", "hooks")], apps: [] },
    mcp: { file: join(".github", "mcp.json"), format: "json", entry: (l) => ({ type: "local", command: l.command, args: [...l.args, "serve", "--stdio"], tools: ["*"] }) },
    hooks: {
      file: join(".github", "hooks", "harnesskit.json"),
      add(doc, command) {
        if (doc["version"] === undefined) doc["version"] = 1;
        upsertEntry(doc, ["hooks", "preToolUse"], { type: "command", bash: command, powershell: command, timeoutSec: 10 });
      },
      remove: (doc) => removeEntries(doc, ["hooks", "preToolUse"]),
    },
    skills: "agents",
    notes: ["Copilot: the server is in .github/mcp.json (Claude Code owns .mcp.json, doc 14 §10 Q4)."],
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    detect: { binaries: ["agy"], homes: (h) => [join(h, ".gemini", "antigravity"), join(h, ".gemini", "config")], project: [join(".agents", "mcp_config.json"), join(".agents", "hooks.json"), join(".agents", "rules")], apps: ["Antigravity.app"] },
    mcp: { file: join(".agents", "mcp_config.json"), format: "json", entry: stdioEntry() },
    hooks: {
      file: join(".agents", "hooks.json"),
      add(doc, command) {
        doc["harnesskit-guard"] = { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command, timeout: 10 }] }] };
      },
      remove(doc) {
        delete doc["harnesskit-guard"];
      },
    },
    skills: "agents",
    notes: ["Antigravity: its edit-tool names are unverified (doc 14 §11), so the hook sees every tool and classifies it."],
  },
  devin: {
    id: "devin",
    label: "Devin Desktop",
    detect: { binaries: ["devin", "devin-desktop", "windsurf", "surf"], homes: (h) => [join(h, ".config", "devin"), join(h, ".codeium", "windsurf")], project: [".devin", ".windsurf"], apps: ["Devin.app", "Windsurf.app"] },
    mcp: { file: join(".devin", "mcp_config.json"), format: "json", entry: stdioEntry() },
    hooks: claudeStyle(join(".devin", "hooks.v1.json"), ""),
    skills: "agents",
    notes: ["Devin: it also reads Claude Code's hook file; the hook is pure, so a second check gives the same answer."],
  },
};
