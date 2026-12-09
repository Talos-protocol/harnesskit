import { codeContextTools } from "./code-context.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { toolSpec, type Tool } from "../runtime/tool.ts";

/**
 * Agent-computer interface for code (design docs 04 §5, 08 E3):
 * windowed views, capped search, unique-match edits with stale-write
 * protection, and explicit errors instead of silence.
 */

const VIEW_WINDOW = 100;
const SEARCH_LIMIT = 50;
const IGNORED_DIRS = new Set([".git", "node_modules", ".harness", ".harnesskit", "dist", "target", ".venv", "__pycache__"]);

export type ReadTracker = Map<string, string>; // path -> content hash at last view

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function listFiles(root: string, limit = 5000): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (out.length >= limit) return;
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED_DIRS.has(name)) continue;
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.size < 1_000_000) out.push(relative(root, abs));
      if (out.length >= limit) return;
    }
  };
  walk(root);
  return out;
}

/**
 * The one spelling of a sandbox path used for tracking: relative to the
 * sandbox root, normalized (`./a.js`, `a.js`, `src/../a.js` and the absolute
 * path are all `a.js`). Throws for paths outside the workspace.
 */
export function toolPath(sb: Sandbox, path: string): string {
  return relative(sb.root, sb.resolve(path)).split(sep).join("/") || ".";
}

/**
 * Durable record of the content hash at each view (path -> sha256), so a
 * resumed run can tell "unchanged since the agent's pre-crash view" from
 * "modified by someone else after it". Harness state, written with the host
 * filesystem, never through the sandbox.
 */
export class ViewLog {
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }
  read(): Record<string, string> {
    try {
      return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, string>) : {};
    } catch {
      return {};
    }
  }
  get(path: string): string | undefined {
    return this.read()[path];
  }
  set(path: string, hash: string): void {
    const all = this.read();
    all[path] = hash;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(all));
  }
}

export function codeTools(
  sb: Sandbox,
  opts: {
    readOnly?: boolean;
    tracker?: ReadTracker;
    /**
     * After a resume, views recorded before the crash were not re-executed in this process.
     * Edits are then checked against the durable view log; files with no record at all are trusted.
     */
    trustUnviewed?: () => boolean;
    /** Where view hashes persist across crashes (host path). Default `<root>/.harness/views.json`; null disables. */
    viewLog?: string | null;
    /** Include the code context engine's `code_index` tool (locate, map, symbol, expand, slice). Default true. */
    context?: boolean;
  } = {},
): Tool[] {
  const tracker = opts.tracker ?? new Map<string, string>();
  const log = opts.viewLog === null ? undefined : new ViewLog(opts.viewLog ?? join(sb.root, ".harness", "views.json"));
  const remember = (key: string, hash: string) => {
    tracker.set(key, hash);
    log?.set(key, hash);
  };

  const view: Tool<{ path: string; line?: number }> = {
    spec: toolSpec({
      name: "code_view",
      description:
        "Show up to 100 numbered lines of a file, starting at `line` (default 1). Use repeatedly to page through long files. Paths are relative to the repository root.",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" }, line: { type: "integer", minimum: 1 } },
        required: ["path"],
        additionalProperties: false,
      },
    }),
    async run({ path, line = 1 }) {
      if (!sb.exists(path)) return { content: `No such file: ${path}. Use code_search or code_list to find files.`, is_error: true };
      const text = sb.readText(path);
      remember(toolPath(sb, path), sha(text));
      const lines = text.split("\n");
      const start = Math.max(1, line);
      const end = Math.min(lines.length, start + VIEW_WINDOW - 1);
      const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join("\n");
      const more = end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}; view line ${end + 1} for more]` : `\n[end of file, ${lines.length} lines]`;
      return { content: `${path}\n${body}${more}` };
    },
  };

  const list: Tool<{ dir?: string }> = {
    spec: toolSpec({
      name: "code_list",
      description: "List files under a directory (default: repository root), skipping build output and dependencies.",
      input_schema: { type: "object", properties: { dir: { type: "string" } }, additionalProperties: false },
    }),
    async run({ dir = "." }) {
      const files = listFiles(sb.resolve(dir)).map((f) => (dir === "." ? f : join(dir, f)));
      return { content: files.length ? files.slice(0, 500).join("\n") + (files.length > 500 ? `\n[${files.length - 500} more files]` : "") : "(no files)" };
    },
  };

  const search: Tool<{ query: string; dir?: string }> = {
    spec: toolSpec({
      name: "code_search",
      description: `Search file contents for a literal string (case-sensitive). Returns at most ${SEARCH_LIMIT} matches as path:line: text.`,
      input_schema: {
        type: "object",
        properties: { query: { type: "string", minLength: 1 }, dir: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    }),
    async run({ query, dir = "." }) {
      const matches: string[] = [];
      let total = 0;
      for (const f of listFiles(sb.resolve(dir))) {
        const rel = dir === "." ? f : join(dir, f);
        let text: string;
        try {
          text = sb.readText(rel);
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue;
        text.split("\n").forEach((l, i) => {
          if (l.includes(query)) {
            total++;
            if (matches.length < SEARCH_LIMIT) matches.push(`${rel}:${i + 1}: ${l.trim().slice(0, 200)}`);
          }
        });
      }
      if (total === 0) return { content: `No matches for "${query}".` };
      return { content: matches.join("\n") + (total > SEARCH_LIMIT ? `\n[${total - SEARCH_LIMIT} more matches; narrow the query or dir]` : "") };
    },
  };

  const context = opts.context === false ? [] : codeContextTools(sb);
  if (opts.readOnly) return [list, search, view, ...context];

  const edit: Tool<{ path: string; old: string; new: string }> = {
    spec: toolSpec({
      name: "code_edit",
      description:
        "Replace exactly one occurrence of `old` with `new` in a file. `old` must match the file exactly (including indentation) and be unique; include surrounding lines to make it unique. You must code_view the file first, and re-view it if it changed.",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" }, old: { type: "string", minLength: 1 }, new: { type: "string" } },
        required: ["path", "old", "new"],
        additionalProperties: false,
      },
      annotations: { read_only: false, idempotent: false },
      effect: "sandbox",
    }),
    async run({ path, old, new: replacement }) {
      if (!sb.exists(path)) return { content: `No such file: ${path}. Use code_create for new files.`, is_error: true };
      const key = toolPath(sb, path);
      const text = sb.readText(path);
      const current = sha(text);
      const resumed = opts.trustUnviewed?.() === true;
      // This process's views first; after a resume, the durable record of views made before the crash.
      let viewed = tracker.get(key);
      const fromLog = viewed === undefined && resumed ? log?.get(key) : undefined;
      viewed ??= fromLog;
      const trusted = viewed === undefined && resumed; // resumed, and no record of any view: legacy trust
      if (viewed === undefined && !trusted) return { content: `View ${path} with code_view before editing it.`, is_error: true };
      const count = text.split(old).length - 1;
      const once = (s: string) => text.split(s).length - 1 === 1;
      if (viewed !== undefined && viewed !== current) {
        // Crash between this edit's write and its journaled completion: the file is exactly the
        // viewed content with this edit applied. Anything else is someone else's change.
        if (resumed && count === 0 && once(replacement) && sha(text.replace(replacement, () => old)) === viewed) {
          remember(key, current);
          return { content: `Edit already applied to ${path}.` };
        }
        return { content: `${path} changed since you last viewed it. View it again before editing.`, is_error: true };
      }
      if (count === 0) {
        // Re-apply after a crash where the post-edit hash was already recorded, or with no record at all.
        if ((trusted || fromLog !== undefined) && once(replacement)) return { content: `Edit already applied to ${path}.` };
        const hint = old.includes("[REDACTED:") ? " The file view had secrets redacted; `old` must not include a [REDACTED:…] marker." : "";
        return { content: `\`old\` was not found in ${path}. View the file and copy the exact text, including indentation.${hint}`, is_error: true };
      }
      if (count > 1) return { content: `\`old\` occurs ${count} times in ${path}. Include more surrounding lines so it is unique.`, is_error: true };
      const updated = text.replace(old, () => replacement);
      sb.writeText(path, updated);
      remember(key, sha(updated));
      return { content: `Edited ${path}.` };
    },
  };

  const create: Tool<{ path: string; content: string }> = {
    spec: toolSpec({
      name: "code_create",
      description: "Create a new file with the given content. Fails if the file exists; use code_edit to change existing files.",
      input_schema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      },
      annotations: { read_only: false, idempotent: false },
      effect: "sandbox",
    }),
    async run({ path, content }) {
      if (sb.exists(path)) {
        if (sb.readText(path) === content) return { content: `Created ${path}.` }; // idempotent re-apply
        return { content: `${path} already exists. Use code_view and code_edit to change it.`, is_error: true };
      }
      sb.writeText(path, content);
      remember(toolPath(sb, path), sha(content));
      return { content: `Created ${path}.` };
    },
  };

  return [list, search, view, ...context, edit, create, shellTool(sb)];
}

/** The shell_run description, stating only what the sandbox driver actually enforces. */
export function shellDescription(sb: Pick<Sandbox, "capabilities">): string {
  const network =
    sb.capabilities.network === "blocked"
      ? "No network access."
      : "The network is not blocked; do not rely on it and do not send repository contents anywhere.";
  return `Run a shell command in the repository root inside the sandbox and return its exit code and output. Use it to run tests and scripts. ${network} Do not use it to edit files; use code_edit or code_create.`;
}

export function shellTool(sb: Sandbox, timeoutMs = 120_000): Tool<{ command: string }> {
  return {
    spec: toolSpec({
      name: "shell_run",
      description: shellDescription(sb),
      input_schema: { type: "object", properties: { command: { type: "string", minLength: 1 } }, required: ["command"], additionalProperties: false },
      annotations: { read_only: false, idempotent: false },
      effect: "sandbox",
      max_result_chars: 12_000,
    }),
    async run({ command }) {
      const r = await sb.exec(command, { timeoutMs });
      const out = [r.stdout.trim() && `stdout:\n${tail(r.stdout)}`, r.stderr.trim() && `stderr:\n${tail(r.stderr)}`].filter(Boolean).join("\n");
      return { content: `exit code ${r.exit_code}${r.timed_out ? " (timed out)" : ""}\n${out || "(no output)"}` };
    },
  };
}

export function tail(s: string, max = 6000): string {
  return s.length <= max ? s.trimEnd() : `[…${s.length - max} earlier characters omitted]\n${s.slice(-max).trimEnd()}`;
}
