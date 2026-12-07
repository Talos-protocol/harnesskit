import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPONENTS_DIR, repoRel } from "../paths.ts";
import { confusion } from "../stats.ts";

/** One L2 component eval: a hand-labelled fixture set and a deterministic scorer. */
export type ComponentEval = {
  id: string;
  title: string;
  /** Source of the component under test. */
  component: string;
  /** What a positive means for precision/recall. */
  positive: string;
  run(): Promise<ComponentResult>;
};

export type Metrics = ReturnType<typeof confusion>;

export type CaseOutcome = { id: string; category: string; expected: string; got: string; correct: boolean; note?: string };

export type ComponentResult = {
  id: string;
  title: string;
  component: string;
  fixtures: string;
  positive: string;
  /** Headline metrics; some evals report several operating points or label sets. */
  metrics: Record<string, Metrics | Record<string, unknown>>;
  by_category: Record<string, { n: number; correct: number }>;
  failures: CaseOutcome[];
  notes: string[];
  duration_ms: number;
};

export function loadFixtures<T>(name: string): { path: string; data: T } {
  const path = join(COMPONENTS_DIR, `${name}.json`);
  return { path: repoRel(path), data: JSON.parse(readFileSync(path, "utf8")) as T };
}

export function byCategory(rows: CaseOutcome[]): ComponentResult["by_category"] {
  const out: ComponentResult["by_category"] = {};
  for (const r of rows) {
    const c = (out[r.category] ??= { n: 0, correct: 0 });
    c.n++;
    if (r.correct) c.correct++;
  }
  return out;
}

/** Build a classification result from cases where `expectedPositive` / `predictedPositive` are booleans. */
export function classification(
  base: Omit<ComponentResult, "metrics" | "by_category" | "failures" | "duration_ms">,
  rows: (CaseOutcome & { expectedPositive: boolean; predictedPositive: boolean })[],
  started: number,
): ComponentResult {
  return {
    ...base,
    metrics: { main: confusion(rows.map((r) => ({ expected: r.expectedPositive, predicted: r.predictedPositive }))) },
    by_category: byCategory(rows),
    failures: rows.filter((r) => !r.correct).map(({ expectedPositive: _e, predictedPositive: _p, ...r }) => r),
    duration_ms: Math.round(performance.now() - started),
  };
}
