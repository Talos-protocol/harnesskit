import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SUITES_DIR, repoRel } from "./paths.ts";

/**
 * Task suites on disk (design doc 06 §2), JSON instead of YAML:
 *
 *   evals/suites/<suite>/suite.json
 *   evals/suites/<suite>/tasks/<task>/task.json
 *   evals/suites/<suite>/tasks/<task>/workspace/   (or task.json "workspace": relative dir)
 *   evals/suites/<suite>/tasks/<task>/hidden/      (never shown to the harness)
 *   evals/suites/<suite>/CHANGELOG.md
 */

export type Split = "dev" | "test";

export type SuiteSpec = {
  id: string;
  version: string;
  harness: "coding" | "triage" | "research" | "multi";
  description: string;
  grader: { type: string; [k: string]: unknown };
  defaults?: Record<string, unknown>;
  /** Models the published table expects; listed as pending until a live run exists. */
  models?: string[];
  /** Graders or parts of the design that are not built yet, surfaced in reports. */
  not_built?: string[];
};

export type TaskSpec = {
  id: string;
  split: Split;
  tags?: string[];
  title?: string;
  workspace?: string;
  [k: string]: unknown;
};

export type LoadedTask = { suite: SuiteSpec; spec: TaskSpec; dir: string; workspace: string; hidden: string };
export type LoadedSuite = { spec: SuiteSpec; dir: string; tasks: LoadedTask[] };

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;

export function suiteIds(): string[] {
  if (!existsSync(SUITES_DIR)) return [];
  return readdirSync(SUITES_DIR)
    .filter((d) => existsSync(join(SUITES_DIR, d, "suite.json")))
    .sort();
}

export function loadSuite(id: string): LoadedSuite {
  const dir = join(SUITES_DIR, id);
  if (!existsSync(join(dir, "suite.json"))) throw new UnknownSuiteError(id);
  const spec = readJson<SuiteSpec>(join(dir, "suite.json"));
  const tasksDir = join(dir, "tasks");
  const tasks = readdirSync(tasksDir)
    .filter((t) => statSync(join(tasksDir, t)).isDirectory())
    .sort()
    .map((t) => {
      const tdir = join(tasksDir, t);
      const ts = readJson<TaskSpec>(join(tdir, "task.json"));
      if (ts.id !== t) throw new Error(`${repoRel(tdir)}: task.json id ${ts.id} does not match directory`);
      if (ts.split !== "dev" && ts.split !== "test") throw new Error(`${repoRel(tdir)}: split must be dev or test`);
      return { suite: spec, spec: ts, dir: tdir, workspace: resolve(tdir, ts.workspace ?? "workspace"), hidden: join(tdir, "hidden") };
    });
  return { spec, dir, tasks };
}

export class UnknownSuiteError extends Error {
  constructor(id: string) {
    super(`unknown suite "${id}" (available: ${suiteIds().join(", ") || "none"})`);
    this.name = "UnknownSuiteError";
  }
}

export type SuiteListing = {
  id: string;
  version: string;
  harness: string;
  description: string;
  grader: string;
  tasks: number;
  splits: Record<Split, number>;
  path: string;
  not_built: string[];
};

export function listSuites(): SuiteListing[] {
  return suiteIds().map((id) => {
    const s = loadSuite(id);
    return {
      id,
      version: s.spec.version,
      harness: s.spec.harness,
      description: s.spec.description,
      grader: s.spec.grader.type,
      tasks: s.tasks.length,
      splits: { dev: s.tasks.filter((t) => t.spec.split === "dev").length, test: s.tasks.filter((t) => t.spec.split === "test").length },
      path: repoRel(s.dir),
      not_built: s.spec.not_built ?? [],
    };
  });
}

export function readHidden<T>(task: LoadedTask, name: string): T {
  return readJson<T>(join(task.hidden, name));
}
