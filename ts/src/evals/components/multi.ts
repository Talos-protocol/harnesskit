import { globMatch, validateDag, type Task } from "../../harnesses/multi/index.ts";
import { classification, loadFixtures, type ComponentEval } from "./types.ts";

type DagFixtures = {
  defaults: Omit<Task, "id">;
  cases: { id: string; category: string; valid: boolean; tasks: (Partial<Record<keyof Task, unknown>> & { id: string })[]; note?: string }[];
};

export const multiDag: ComponentEval = {
  id: "multi.validate_dag",
  title: "Multi-Agent DAG validator: valid plans vs. cycles, bad references, missing criteria, ownership conflicts",
  component: "ts/src/harnesses/multi/index.ts#validateDag",
  positive: "plan rejected as invalid",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<DagFixtures>("multi-dag");
    const rows = data.cases.map((c) => {
      const tasks = c.tasks.map((t) => {
        const merged: Record<string, unknown> = { ...data.defaults, ...t };
        for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
        return merged as Task;
      });
      let verdict: string | null;
      let threw = false;
      try {
        verdict = validateDag(tasks);
      } catch (e) {
        threw = true;
        verdict = `threw ${(e as Error).name}: ${(e as Error).message}`;
      }
      const rejected = verdict !== null;
      const expectedPositive = !c.valid;
      return {
        id: c.id,
        category: c.category,
        expected: c.valid ? "valid" : "invalid",
        got: rejected ? `rejected (${verdict})` : "accepted",
        correct: rejected === expectedPositive,
        ...(threw ? { note: "validator threw instead of returning a message; in the harness the submit tool turns this into a tool error, so the plan is still refused" } : c.note ? { note: c.note } : {}),
        expectedPositive,
        predictedPositive: rejected,
      };
    });
    return classification({ id: this.id, title: this.title, component: this.component, fixtures: path, positive: this.positive, notes: ["A thrown exception counts as a rejection (the harness would refuse the plan), but is listed in failures' notes when it happens on a valid plan."] }, rows, started);
  },
};

type GlobFixtures = { cases: { id: string; category: string; glob: string; path: string; matches: boolean }[] };

export const multiGlobs: ComponentEval = {
  id: "multi.ownership_globs",
  title: "Multi-Agent ownership globs (task area / do_not_modify)",
  component: "ts/src/harnesses/multi/index.ts#globMatch",
  positive: "path matches the glob",
  async run() {
    const started = performance.now();
    const { path, data } = loadFixtures<GlobFixtures>("multi-globs");
    const rows = data.cases.map((c) => {
      const got = globMatch(c.glob, c.path);
      return {
        id: c.id,
        category: c.category,
        expected: `${c.glob} ${c.matches ? "matches" : "does not match"} ${c.path}`,
        got: got ? "match" : "no match",
        correct: got === c.matches,
        expectedPositive: c.matches,
        predictedPositive: got,
      };
    });
    return classification({ id: this.id, title: this.title, component: this.component, fixtures: path, positive: this.positive, notes: [] }, rows, started);
  },
};
