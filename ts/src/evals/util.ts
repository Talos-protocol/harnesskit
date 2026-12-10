import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Small helpers the eval tooling needs. The harness itself is the Rust engine (`harnesskit`);
 * nothing here drives a model.
 */

/** RFC 8785 canonical JSON: keys sorted by UTF-16 code units, no whitespace. */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalize: non-finite number");
      return Object.is(value, -0) ? "0" : String(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort((a, b) => {
          const n = Math.min(a.length, b.length);
          for (let i = 0; i < n; i++) {
            const d = a.charCodeAt(i) - b.charCodeAt(i);
            if (d !== 0) return d;
          }
          return a.length - b.length;
        });
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalize: unsupported type ${typeof value}`);
  }
}

export function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Paths HarnessKit and the agents write in a workspace: never part of a task's answer. */
export const HARNESS_MANAGED_PATHS = [".harness", ".harnesskit", ".codex", ".claude", ".agents", ".cursor", ".devin", ".github/hooks", ".github/mcp.json", ".mcp.json", "AGENTS.md", "CLAUDE.md", "harnesskit.toml"] as const;

/** Where a task workspace keeps its fixtures for the harness (the engine's presets read these). */
export const LOCAL_ISSUES = ".harnesskit/issues/issues.json";
export const LOCAL_OBSERVABILITY = ".harnesskit/observability.json";
export const LOCAL_CORPUS = ".harnesskit/corpus.json";

/** The model id Claude Code takes, or null when the ref is not a Claude model. */
export function claudeModel(ref: string): string | null {
  const m = ref.trim();
  if (["haiku", "sonnet", "opus", "inherit"].includes(m)) return m;
  const bare = m.startsWith("anthropic:") ? m.slice("anthropic:".length) : m.includes(":") ? null : m;
  return bare && /^claude-[a-z0-9.-]+$/.test(bare) ? bare : null;
}

/** The Antigravity subagent tier for a ref ("flash", "pro", "inherit"), or null. */
export function antigravityTier(ref: string): "flash" | "pro" | "inherit" | null {
  const m = ref.trim().toLowerCase();
  if (m === "flash" || m === "pro" || m === "inherit") return m;
  return /flash|lite|haiku|hydrogen/.test(m) ? "flash" : null;
}

/** A journal's events (one JSON object per line; a torn last line is skipped). */
export function readJournal(path: string): { type: string; data: Record<string, unknown> }[] {
  const out: { type: string; data: Record<string, unknown> }[] = [];
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { type?: unknown; data?: unknown };
      if (typeof e.type === "string") out.push({ type: e.type, data: (e.data && typeof e.data === "object" ? e.data : {}) as Record<string, unknown> });
    } catch {
      /* a torn line */
    }
  }
  return out;
}
