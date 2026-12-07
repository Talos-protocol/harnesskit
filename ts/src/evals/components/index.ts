import { provenance, type Provenance } from "../provenance.ts";
import { codeEdit, hookGuards } from "./coding.ts";
import { durableCrashResume } from "./durable.ts";
import { multiDag, multiGlobs } from "./multi.ts";
import { researchClaimSupport, researchQuoteFidelity } from "./research.ts";
import { triageDedup, triageGrounding } from "./triage.ts";
import type { ComponentEval, ComponentResult, ComponentSplit } from "./types.ts";

/** L2 component evals (design doc 06 §1): deterministic, no model calls, real measured numbers. */
export const COMPONENT_EVALS: ComponentEval[] = [triageGrounding, triageDedup, researchQuoteFidelity, researchClaimSupport, codeEdit, multiDag, multiGlobs, durableCrashResume, hookGuards];

export type ComponentsRun = {
  schema: "harnesskit-evals/components/0.2";
  kind: "components";
  provenance: Provenance;
  /**
   * Headline results: the frozen held-out TEST split for every eval that has
   * one (and the exhaustive `all` run for crash/resume). This is the array
   * reports and the site lead with.
   */
  results: ComponentResult[];
  /** The same evals on the DEV split: fixtures seen while fixing; effectively train-set numbers. */
  dev_results: ComponentResult[];
};

export type ComponentRunOptions = {
  only?: string[];
  /** Splits to run (default dev and test). */
  splits?: ("dev" | "test")[];
  /** Run crash/resume at every Nth crash point only (CI); default 1 = every point. */
  crashStride?: number;
  /** Skip crash/resume entirely. */
  skipCrash?: boolean;
  onProgress?: (msg: string) => void;
};

export function selectEvals(only?: string[]): ComponentEval[] {
  return COMPONENT_EVALS.filter((e) => !only?.length || only.some((o) => e.id === o || e.id.startsWith(`${o}.`) || e.id.startsWith(o)));
}

export async function runComponentEvals(opts: ComponentRunOptions = {}): Promise<ComponentsRun> {
  const splits = opts.splits ?? ["dev", "test"];
  const selected = selectEvals(opts.only).filter((e) => !(opts.skipCrash && e.id === "durable.crash_resume"));
  const results: ComponentResult[] = [];
  const dev: ComponentResult[] = [];
  for (const e of selected) {
    const order: ComponentSplit[] = e.splits.includes("all") ? ["all"] : splits.filter((s) => e.splits.includes(s));
    for (const split of order) {
      opts.onProgress?.(`component ${e.id} [${split}] …`);
      const r = await e.run({ split, ...(opts.crashStride ? { crashStride: opts.crashStride } : {}) });
      (split === "dev" ? dev : results).push(r);
    }
  }
  const flags = [
    opts.only?.length ? `--only ${opts.only.join(",")}` : "",
    opts.splits ? `--split ${opts.splits.join(",")}` : "",
    opts.crashStride && opts.crashStride > 1 ? `--crash-stride ${opts.crashStride}` : "",
    opts.skipCrash ? "--skip-crash" : "",
  ].filter(Boolean);
  return {
    schema: "harnesskit-evals/components/0.2",
    kind: "components",
    provenance: provenance({ adapter: "none (deterministic, no model)", command: ["node ts/src/evals/cli.ts components", ...flags].join(" ") }),
    results,
    dev_results: dev,
  };
}

export type { ComponentEval, ComponentResult, ComponentSplit } from "./types.ts";
