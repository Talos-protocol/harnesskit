import { provenance, type Provenance } from "../provenance.ts";
import { codeEdit, hookGuards } from "./coding.ts";
import { durableCrashResume } from "./durable.ts";
import { multiDag, multiGlobs } from "./multi.ts";
import { researchQuotes } from "./research.ts";
import { triageDedup, triageGrounding } from "./triage.ts";
import type { ComponentEval, ComponentResult } from "./types.ts";

/** L2 component evals (design doc 06 §1): deterministic, no model calls, real measured numbers. */
export const COMPONENT_EVALS: ComponentEval[] = [triageGrounding, triageDedup, researchQuotes, codeEdit, multiDag, multiGlobs, durableCrashResume, hookGuards];

export type ComponentsRun = {
  schema: "harnesskit-evals/components/0.1";
  kind: "components";
  provenance: Provenance;
  results: ComponentResult[];
};

export async function runComponentEvals(opts: { only?: string[]; onProgress?: (msg: string) => void } = {}): Promise<ComponentsRun> {
  const selected = COMPONENT_EVALS.filter((e) => !opts.only?.length || opts.only.some((o) => e.id === o || e.id.startsWith(`${o}.`) || e.id.startsWith(o)));
  const results: ComponentResult[] = [];
  for (const e of selected) {
    opts.onProgress?.(`component ${e.id} …`);
    results.push(await e.run());
  }
  return {
    schema: "harnesskit-evals/components/0.1",
    kind: "components",
    provenance: provenance({ adapter: "none (deterministic, no model)", command: `node ts/src/evals/cli.ts components${opts.only?.length ? ` --only ${opts.only.join(",")}` : ""}` }),
    results,
  };
}

export type { ComponentEval, ComponentResult } from "./types.ts";
