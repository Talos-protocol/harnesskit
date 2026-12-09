import type { Sandbox } from "../../sandbox/sandbox.ts";
import { codeWorkspace } from "../../tools/code-context.ts";

/**
 * Triage localization pre-pass (adaptive strategy), before the investigate conversation: the
 * context engine's `locate` (doc 20) ranks the checkout's files and definitions against the issue
 * text, fusing identifier-aware search over definitions, file and name matching (with a strong
 * boost for files the issue names outright) and the call/import graph. On the retrieval lab it put
 * the gold file first for 47% of SWE-bench Lite issues, against 31% for the earlier file-name pass.
 * The model still reads the code and decides.
 *
 * Deterministic given the checkout: callers journal it as one activity.
 */

export type Candidate = { path: string; score: number; symbols: string[] };

export async function rankFiles(sb: Pick<Sandbox, "root">, issueText: string, k = 10): Promise<Candidate[]> {
  const ws = await codeWorkspace(sb.root);
  const r = await ws.code.locate(issueText, { maxFiles: k, maxUnits: 60 });
  return r.files.map((f) => ({
    path: f.path,
    score: Math.round(f.score * 1e6) / 1e6,
    symbols: [...new Set(r.units.filter((u) => u.path === f.path && u.kind !== "module").map((u) => u.qualname))].slice(0, 6),
  }));
}

export function candidatesText(c: Candidate[]): string {
  if (c.length === 0) return "(none)";
  return c.map((x, i) => `${i + 1}. ${x.path}${x.symbols.length ? `  (defines ${x.symbols.join(", ")})` : ""}`).join("\n");
}
