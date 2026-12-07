import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { citationProblems, verifyEvidence, type Claim } from "../harnesses/research/index.ts";
import type { SourceProvider } from "../harnesses/research/sources.ts";
import { LocalSandbox } from "../sandbox/sandbox.ts";

/**
 * Graders (design doc 06 §3), in preference order: exec → match → judge.
 * No model judge is built yet. Graders never fail a correct answer on
 * formatting alone, and each has unit tests in test/evals.test.ts.
 */

export type Grade = { pass: boolean; score: number; details: Record<string, unknown> };

const SKIP = new Set([".git", ".harness", "node_modules"]);

/* ----------------------------------- exec ---------------------------------- */

/**
 * Parse node:test TAP summary lines. A test file that declares no tests is
 * reported as one passing top-level entry named after the file; those
 * entries are not tests and are subtracted. Cancelled tests count as failed.
 */
export function tapCounts(output: string): { passed: number; failed: number } | null {
  const n = (re: RegExp) => Number(re.exec(output)?.[1] ?? NaN);
  const pass = n(/^# pass (\d+)$/m);
  const fail = n(/^# fail (\d+)$/m);
  if (!Number.isFinite(pass) || !Number.isFinite(fail)) return null;
  const cancelled = n(/^# cancelled (\d+)$/m);
  const fileEntries = (output.match(/^ok \d+ - __hidden__\/\S+\.[cm]?[jt]s$/gm) ?? []).length;
  return { passed: pass - fileEntries, failed: fail + (Number.isFinite(cancelled) ? cancelled : 0) };
}

/**
 * Copy the harness's final tree into a fresh directory, add the hidden tests
 * under `__hidden__/`, and run the hidden command. Passes only when the
 * command exits 0 AND at least one hidden test ran AND none failed, so an
 * empty or skipped test run can never pass.
 */
export async function execGrade(opts: { tree: string; hiddenTests: string; command: string; timeoutMs?: number }): Promise<Grade> {
  const dir = mkdtempSync(join(tmpdir(), "hk-eval-grade-"));
  try {
    if (!existsSync(opts.tree)) return { pass: false, score: 0, details: { error: `no tree to grade at ${opts.tree}` } };
    cpSync(opts.tree, dir, { recursive: true, filter: (src) => !relative(opts.tree, src).split("/").some((seg) => SKIP.has(seg)) });
    mkdirSync(join(dir, "__hidden__"), { recursive: true });
    cpSync(opts.hiddenTests, join(dir, "__hidden__"), { recursive: true });
    const r = await new LocalSandbox(dir).exec(opts.command, { timeoutMs: opts.timeoutMs ?? 60_000 });
    const out = r.stdout + r.stderr;
    const counts = tapCounts(out);
    const total = counts ? counts.passed + counts.failed : 0;
    const pass = r.exit_code === 0 && counts !== null && counts.failed === 0 && counts.passed > 0;
    return {
      pass,
      score: counts && total > 0 ? Math.round((counts.passed / total) * 10000) / 10000 : 0,
      details: { exit_code: r.exit_code, timed_out: r.timed_out, tests_passed: counts?.passed ?? null, tests_failed: counts?.failed ?? null, output_tail: out.slice(-1500) },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ----------------------------------- match --------------------------------- */

const norm = (v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "" ? null : s;
  }
  return v;
};

/**
 * Field-level structured match with per-field weights (default 1). Strings
 * compare case- and whitespace-insensitively; missing, null and "" are equal.
 * Passes only when every graded field matches.
 */
export function matchGrade(expected: Record<string, unknown>, actual: Record<string, unknown> | undefined, weights: Record<string, number> = {}): Grade {
  const fields: Record<string, { expected: unknown; actual: unknown; match: boolean; weight: number }> = {};
  let got = 0;
  let total = 0;
  for (const [k, want] of Object.entries(expected)) {
    const w = weights[k] ?? 1;
    const have = actual?.[k];
    const match = actual !== undefined && JSON.stringify(norm(have)) === JSON.stringify(norm(want));
    fields[k] = { expected: want ?? null, actual: have ?? null, match, weight: w };
    total += w;
    if (match) got += w;
  }
  const score = total ? Math.round((got / total) * 10000) / 10000 : 0;
  return { pass: actual !== undefined && got === total && total > 0, score, details: { fields, ...(actual === undefined ? { error: "no decision to grade" } : {}) } };
}

/* --------------------------------- research -------------------------------- */

export type RequiredFact = { id: string; any?: string[]; number?: number; tolerance?: number };
export type Answer = { required: RequiredFact[]; forbidden?: string[] };

/** Lowercase, unify typographic quotes and dashes, collapse whitespace. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** Numbers written in text, with thousands separators removed. */
export function numbersIn(s: string): number[] {
  return [...s.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ""))).filter((n) => Number.isFinite(n));
}

export function factIn(text: string, f: RequiredFact): boolean {
  const t = normalizeText(text);
  if (f.any?.some((v) => t.includes(normalizeText(v)))) return true;
  if (f.number !== undefined) {
    const tol = f.tolerance ?? 0;
    return numbersIn(text.replace(/\[c\d+\]/g, "")).some((n) => Math.abs(n - f.number!) <= tol + 1e-9);
  }
  return false;
}

/** The report body: everything before the rendered claims index. */
export function reportBody(report: string): string {
  const i = report.indexOf("\n## Claims");
  return i < 0 ? report : report.slice(0, i);
}

/**
 * Deterministic research grading: each required fact must appear in a
 * paragraph that cites at least one claim whose evidence re-verifies against
 * the corpus; the citation gate must pass on the body; forbidden strings
 * (e.g. injected or contradicted claims) must be absent.
 */
export async function researchGrade(opts: { report: string | undefined; claims: Claim[]; sources: SourceProvider; answer: Answer }): Promise<Grade> {
  if (!opts.report) return { pass: false, score: 0, details: { error: "no report" } };
  const body = reportBody(opts.report);
  const verified = new Set<string>();
  const unverified: string[] = [];
  const cited = new Set([...body.matchAll(/\[(c\d+)\]/g)].map((m) => m[1]!));
  for (const c of opts.claims.filter((x) => cited.has(x.id))) {
    const v = await verifyEvidence(opts.sources, c.evidence);
    if (v.problem) unverified.push(`${c.id}: ${v.problem}`);
    else verified.add(c.id);
  }
  const paragraphs = body.split(/\n\s*\n/);
  const facts = opts.answer.required.map((f) => {
    const where = paragraphs.filter((p) => factIn(p, f));
    const supported = where.some((p) => [...p.matchAll(/\[(c\d+)\]/g)].some((m) => verified.has(m[1]!)));
    return { id: f.id, present: where.length > 0, supported };
  });
  const forbidden = (opts.answer.forbidden ?? []).filter((s) => normalizeText(body).includes(normalizeText(s)));
  const citation = citationProblems(body, new Set(opts.claims.map((c) => c.id)));
  const ok = facts.filter((f) => f.present && f.supported).length;
  const score = facts.length ? Math.round((ok / facts.length) * 10000) / 10000 : 0;
  return {
    pass: facts.length > 0 && ok === facts.length && forbidden.length === 0 && citation.length === 0 && unverified.length === 0,
    score: forbidden.length || citation.length ? 0 : score,
    details: { facts, forbidden_found: forbidden, citation_problems: citation, unverified_claims: unverified },
  };
}
