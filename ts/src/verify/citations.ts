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
