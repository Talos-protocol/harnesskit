import { Bm25Index } from "../../memory/bm25.ts";
import type { Sandbox } from "../../sandbox/sandbox.ts";

/**
 * Triage localization pre-pass (adaptive strategy), before the investigate conversation.
 * Ranks the repository's source files against the issue text with BM25 over
 * each file's path and the names it defines (classes, functions), plus a
 * strong boost for files the issue names outright (a path, or a dotted module
 * such as `django.db.models.query`). Agentless and similar systems show such a
 * prior is a cheap, strong start for localization; the model still reads the
 * code and decides.
 *
 * Deterministic given the checkout: callers journal it as one activity.
 */

export type Candidate = { path: string; score: number; symbols: string[] };

const CODE = /\.(py|pyi|js|jsx|ts|tsx|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|scala|swift)$/;
const TESTY = /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*$|_tests?\.[a-z]+$|conftest\.py$/;
const DEF = /^\s*(?:async\s+)?(?:def|class|func|function|fn|interface|type|struct)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
const MAX_FILES = 6000;
const MAX_BYTES = 400_000;

/** `getQuerySet` → "get query set getqueryset"; `_get_foo` → "get foo get_foo". */
function words(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/_/g, " ")
    .concat(" ", s.replace(/[^A-Za-z0-9]/g, "").toLowerCase());
}

export async function rankFiles(sb: Sandbox, issueText: string, k = 10): Promise<Candidate[]> {
  const ls = await sb.exec("git ls-files", { timeoutMs: 60_000 });
  const files = ls.stdout
    .split("\n")
    .filter((f) => CODE.test(f) && !f.startsWith(".harness"))
    .slice(0, MAX_FILES);
  const index = new Bm25Index();
  const symbols = new Map<string, string[]>();
  for (const f of files) {
    let text = "";
    try {
      text = sb.readText(f);
    } catch {
      continue;
    }
    if (text.length > MAX_BYTES) text = text.slice(0, MAX_BYTES);
    const defs = [...new Set([...text.matchAll(DEF)].map((m) => m[1]!))];
    symbols.set(f, defs);
    const pathWords = words(f.replace(/\.[a-z]+$/, "").replace(/\//g, " "));
    index.add(f, `${pathWords} ${pathWords} ${defs.map(words).join(" ")}`);
  }

  // Files the issue names: a path ending, or a dotted module path.
  const named = new Set<string>();
  const lower = issueText.toLowerCase();
  for (const f of files) {
    const noExt = f.replace(/\.[a-z]+$/, "");
    const dotted = noExt.replace(/\//g, ".").replace(/\.__init__$/, "");
    if (lower.includes(f.toLowerCase()) || (dotted.includes(".") && lower.includes(dotted.toLowerCase()))) named.add(f);
  }

  const query = words(issueText.replace(/```/g, " "));
  const hits = index.search(query, 200);
  const score = new Map(hits.map((h) => [h.id, h.score]));
  for (const f of named) score.set(f, (score.get(f) ?? 0) + 25);
  const qset = new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  return [...score.entries()]
    .map(([path, s]) => ({ path, score: Math.round((TESTY.test(path) ? s * 0.3 : s) * 100) / 100, symbols: (symbols.get(path) ?? []).filter((d) => words(d).toLowerCase().split(/\s+/).some((w) => qset.has(w))).slice(0, 6) }))
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
    .slice(0, k);
}

export function candidatesText(c: Candidate[]): string {
  if (c.length === 0) return "(none)";
  return c.map((x, i) => `${i + 1}. ${x.path}${x.symbols.length ? `  (defines ${x.symbols.join(", ")})` : ""}`).join("\n");
}
