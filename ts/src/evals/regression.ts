import type { ComponentResult, ComponentsRun } from "./components/index.ts";

/**
 * Regression gate for CI: compare a fresh components run with the committed
 * baseline (evals/results/latest.json). Components are deterministic, so any
 * drop is a regression; the tolerance only absorbs float formatting.
 *
 * Checked: every confusion-matrix metric's accuracy (per eval, per split,
 * test split first) and crash/resume's recovered rate (a sampled CI run must
 * still recover every crash point it injects; the baseline is 100%).
 */

export type Regression = { id: string; split: string; metric: string; baseline: number; current: number; detail: string };
export type CheckReport = { ok: boolean; checked: number; regressions: Regression[]; improvements: { id: string; split: string; metric: string; baseline: number; current: number }[]; missing: string[]; notes: string[] };

const accuracyOf = (m: unknown): number | null => {
  const x = m as { n?: unknown; accuracy?: unknown; tp?: unknown };
  return typeof x?.n === "number" && "tp" in (x as object) && typeof x.accuracy === "number" ? x.accuracy : null;
};

function crashRate(r: ComponentResult): number | null {
  const all = r.metrics["all"] as { positions?: number; recovered?: number } | undefined;
  if (!all || typeof all.positions !== "number" || !all.positions) return null;
  return (all.recovered ?? 0) / all.positions;
}

export function checkAgainstBaseline(current: ComponentsRun, baseline: { results: ComponentResult[]; dev_results?: ComponentResult[] }, tolerance = 1e-9): CheckReport {
  const key = (r: ComponentResult) => `${r.id}\u0000${r.split ?? "test"}`;
  const base = new Map<string, ComponentResult>();
  for (const r of [...baseline.results, ...(baseline.dev_results ?? [])]) base.set(key(r), r);
  const regressions: Regression[] = [];
  const improvements: CheckReport["improvements"] = [];
  const missing: string[] = [];
  const notes: string[] = [];
  let checked = 0;
  for (const r of [...current.results, ...current.dev_results]) {
    const b = base.get(key(r));
    if (!b) {
      missing.push(`${r.id} [${r.split}]: no baseline in latest.json (new eval or split); not gated`);
      continue;
    }
    if (b.fixtures_sha256 && r.fixtures_sha256 && b.fixtures_sha256 !== r.fixtures_sha256) {
      notes.push(`${r.id} [${r.split}]: fixture file changed since the baseline (${b.fixtures_sha256.slice(0, 12)} → ${r.fixtures_sha256.slice(0, 12)}); compared anyway`);
    }
    if (r.id === "durable.crash_resume") {
      const cur = crashRate(r);
      const was = crashRate(b);
      if (cur === null || was === null) continue;
      checked++;
      if (cur + tolerance < was) {
        const all = r.metrics["all"] as { positions: number; recovered: number };
        regressions.push({ id: r.id, split: r.split, metric: "recovered_rate", baseline: was, current: cur, detail: `${all.recovered}/${all.positions} crash points recovered${r.sample ? ` (${r.sample})` : ""}; failures: ${r.failures.slice(0, 5).map((f) => f.id).join(", ")}` });
      }
      continue;
    }
    for (const [name, m] of Object.entries(r.metrics)) {
      const cur = accuracyOf(m);
      const was = accuracyOf(b.metrics[name]);
      if (cur === null || was === null) continue;
      checked++;
      if (cur + tolerance < was) {
        regressions.push({ id: r.id, split: r.split, metric: name, baseline: was, current: cur, detail: `newly wrong: ${r.failures.filter((f) => !b.failures.some((g) => g.id === f.id)).slice(0, 8).map((f) => f.id).join(", ") || "(see failures)"}` });
      } else if (cur > was + tolerance) improvements.push({ id: r.id, split: r.split, metric: name, baseline: was, current: cur });
    }
  }
  return { ok: regressions.length === 0, checked, regressions, improvements, missing, notes };
}

export function renderCheck(c: CheckReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const out = [`regression check: ${c.ok ? "OK" : "REGRESSION"} (${c.checked} metrics compared with evals/results/latest.json)`];
  for (const r of c.regressions) out.push(`  ✗ ${r.id} [${r.split}] ${r.metric}: ${pct(r.baseline)} → ${pct(r.current)} — ${r.detail}`);
  for (const r of c.improvements) out.push(`  ↑ ${r.id} [${r.split}] ${r.metric}: ${pct(r.baseline)} → ${pct(r.current)} (update latest.json with \`export\` to raise the bar)`);
  for (const m of c.missing) out.push(`  · ${m}`);
  for (const n of c.notes) out.push(`  · ${n}`);
  return out.join("\n");
}
