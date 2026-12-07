import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPONENTS_DIR, repoRel } from "../paths.ts";
import { confusion } from "../stats.ts";

/**
 * Fixture splits. `dev` fixtures were seen while the components were being fixed,
 * so their numbers are effectively train-set numbers. `test` fixtures are frozen
 * (sha256 in evals/components/FROZEN.md) before any further fix and are the
 * headline. `all` is for evals without labelled fixtures (crash/resume is
 * exhaustive over every journal position, so it has no held-out notion).
 */
export type ComponentSplit = "dev" | "test" | "all";

export type ComponentRunOptions = {
  split: ComponentSplit;
  /** durable.crash_resume only: inject at every Nth crash point instead of all of them (CI). */
  crashStride?: number;
};

/** One L2 component eval: labelled fixture splits and a deterministic scorer. */
export type ComponentEval = {
  id: string;
  title: string;
  /** Source of the component under test. */
  component: string;
  /** What a positive means for precision/recall. */
  positive: string;
  /** Splits this eval has fixtures for. */
  splits: readonly ComponentSplit[];
  run(opts: ComponentRunOptions): Promise<ComponentResult>;
};

export type Metrics = ReturnType<typeof confusion>;

export type CaseOutcome = { id: string; category: string; expected: string; got: string; correct: boolean; note?: string };

/** Where a result's fixtures came from. Spread into every ComponentResult. */
export type FixtureMeta = {
  fixtures: string;
  split: ComponentSplit;
  fixture_version: string | null;
  fixtures_sha256: string | null;
  /** True when the fixture file's sha256 matches its entry in FROZEN.md. */
  frozen: boolean;
};

export type ComponentResult = FixtureMeta & {
  id: string;
  title: string;
  component: string;
  positive: string;
  /** Headline metrics; some evals report several operating points or label sets. */
  metrics: Record<string, Metrics | Record<string, unknown>>;
  by_category: Record<string, { n: number; correct: number }>;
  failures: CaseOutcome[];
  notes: string[];
  /** Set when only a sample of the cases ran (e.g. CI's every-5th crash point). */
  sample?: string;
  duration_ms: number;
};

export const FROZEN_PATH = join(COMPONENTS_DIR, "FROZEN.md");

export class FrozenFixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrozenFixtureError";
  }
}

/**
 * Frozen test fixtures from FROZEN.md: table rows of the form
 * `| test/<name>.json | <version> | <sha256> | ... |`.
 */
export function frozenManifest(path = FROZEN_PATH): Map<string, { version: string; sha256: string }> {
  const out = new Map<string, { version: string; sha256: string }>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^\|\s*`?(test\/[\w.-]+\.json)`?\s*\|\s*`?([\w.-]+)`?\s*\|\s*`?([0-9a-f]{64})`?\s*\|/.exec(line);
    if (m) out.set(m[1]!, { version: m[2]!, sha256: m[3]! });
  }
  return out;
}

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/**
 * Load `<split>/<name>.json`. A `test` file must match its FROZEN.md sha256:
 * a changed test split is refused (set HK_EVALS_ALLOW_UNFROZEN=1 only while
 * regenerating a new test VERSION, then re-freeze it).
 */
export function loadFixtures<T>(name: string, split: Exclude<ComponentSplit, "all">): { meta: FixtureMeta; data: T } {
  const rel = `${split}/${name}.json`;
  const path = join(COMPONENTS_DIR, rel);
  const text = readFileSync(path);
  const digest = sha256(text);
  const data = JSON.parse(text.toString("utf8")) as T & { version?: string };
  let frozen = false;
  if (split === "test") {
    const entry = frozenManifest().get(rel);
    frozen = entry?.sha256 === digest;
    if (!frozen && process.env["HK_EVALS_ALLOW_UNFROZEN"] !== "1") {
      throw new FrozenFixtureError(
        entry
          ? `${rel} sha256 ${digest} does not match FROZEN.md (${entry.sha256}): a frozen test split was modified. Restore it, or add a new test version and record it in FROZEN.md and evals/components/CHANGELOG.md.`
          : `${rel} is not recorded in FROZEN.md; freeze it (sha256 ${digest}) before reporting on it.`,
      );
    }
  }
  return { meta: { fixtures: repoRel(path), split, fixture_version: data.version ?? null, fixtures_sha256: digest, frozen }, data };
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

/** Header fields every eval spreads into its result. */
export function header(e: Pick<ComponentEval, "id" | "title" | "component" | "positive">, meta: FixtureMeta, notes: string[] = []) {
  return { id: e.id, title: e.title, component: e.component, positive: e.positive, ...meta, notes };
}

/** Narrow a run's split to one with fixture files. */
export function fixtureSplit(split: ComponentSplit): "dev" | "test" {
  if (split === "all") throw new Error("this eval has dev and test fixture splits; run it with split dev or test");
  return split;
}
