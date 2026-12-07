/**
 * Citation check (verify, gate `research.citations`): a report may cite only
 * known claims, and every factual paragraph must cite one. Moved from the
 * research recipe, which re-exports it.
 */

/** Every marker must name a verified claim; every paragraph with digits or named facts must carry a marker. */
export function citationProblems(report: string, ids: Set<string>): string[] {
  const problems: string[] = [];
  for (const m of report.matchAll(/\[(c\d+)\]/g)) if (!ids.has(m[1]!)) problems.push(`unknown claim marker [${m[1]}]`);
  for (const para of report.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p || p.startsWith("#") || /^[-*]\s*open question/i.test(p)) continue;
    if (/\d/.test(p.replace(/\[c\d+\]/g, "")) && !/\[c\d+\]/.test(p)) problems.push(`uncited factual paragraph: "${p.slice(0, 80)}…"`);
  }
  return [...new Set(problems)];
}

const numbers = (s: string) => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((x) => x.replace(/,(?=\d{3}(?!\d))/g, ""));

/** Values derivable from two cited numbers: difference, sum, ratio, and percent change. */
function derived(pool: number[]): number[] {
  const out: number[] = [];
  for (const a of pool)
    for (const b of pool) {
      if (a === b) continue;
      out.push(Math.abs(a - b), a + b);
      if (b !== 0) out.push(a / b, ((a - b) / b) * 100, Math.abs(((a - b) / b) * 100));
    }
  return out;
}

/** True when `x` rounds to `text` at the precision `text` is written in (e.g. "2.5" matches 2.4999). */
function matchesAt(text: string, x: number): boolean {
  const decimals = text.includes(".") ? text.split(".")[1]!.length : 0;
  return Math.abs(Number(text) - x) < 0.5 * 10 ** -decimals + 1e-9;
}

export type NumberOptions = {
  /** Verified evidence quotes per claim id: numbers in a cited claim's sources are grounded (product names like "Ingest 3.0"). */
  evidence?: ReadonlyMap<string, readonly string[]>;
  /** Text the run was given (the research question): its numbers are not claims. */
  given?: string;
};

/**
 * Numbers check (verify, gate `grounding.numbers` for reports): every number
 * in a paragraph that cites claims must come from what that paragraph cites:
 * a cited claim's text, its verified evidence quotes, or a difference, sum,
 * ratio or percent change of two such numbers (at the precision written).
 * Numbers in the question itself are given. Thousands separators are ignored.
 * Headings, "open question" bullets and uncited paragraphs are skipped; an
 * uncited factual paragraph is the citation check's finding. Mirrors the
 * research-synthesise-with-citations skill's `cite-check.mjs`.
 */
export function numberProblems(report: string, claims: ReadonlyMap<string, string>, opts: NumberOptions = {}): string[] {
  const problems: string[] = [];
  const given = new Set(numbers(opts.given ?? ""));
  for (const para of report.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p || p.startsWith("#") || /^[-*]\s*open question/i.test(p)) continue;
    const cited = [...new Set([...p.matchAll(/\[(c\d+)\]/g)].map((m) => m[1]!))];
    if (cited.length === 0) continue;
    const texts = cited.flatMap((id) => [claims.get(id) ?? "", ...(opts.evidence?.get(id) ?? [])]);
    const pool = new Set([...texts.flatMap(numbers), ...given]);
    const values = [...new Set([...texts.flatMap(numbers)].map(Number))].filter(Number.isFinite);
    const derivable = derived(values);
    for (const n of new Set(numbers(p.replace(/\[c\d+\]/g, "")))) {
      if (pool.has(n) || derivable.some((x) => matchesAt(n, x))) continue;
      problems.push(`number ${n} is not in the claims this paragraph cites (${cited.join(", ")})`);
    }
  }
  return [...new Set(problems)];
}
