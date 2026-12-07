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

/**
 * Numbers check (verify, gate `grounding.numbers` for reports): every number
 * in a paragraph that cites claims must appear in the text of a claim it
 * cites (thousands separators ignored). Headings, "open question" bullets and
 * uncited paragraphs are skipped; an uncited factual paragraph is the
 * citation check's finding. Mirrors the research-synthesise-with-citations
 * skill's `cite-check.mjs`.
 */
export function numberProblems(report: string, claims: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const para of report.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p || p.startsWith("#") || /^[-*]\s*open question/i.test(p)) continue;
    const cited = [...p.matchAll(/\[(c\d+)\]/g)].map((m) => m[1]!);
    if (cited.length === 0) continue;
    const pool = new Set(cited.flatMap((id) => numbers(claims.get(id) ?? "")));
    for (const n of new Set(numbers(p.replace(/\[c\d+\]/g, "")))) if (!pool.has(n)) problems.push(`number ${n} is not in the claims this paragraph cites (${[...new Set(cited)].join(", ")})`);
  }
  return [...new Set(problems)];
}
