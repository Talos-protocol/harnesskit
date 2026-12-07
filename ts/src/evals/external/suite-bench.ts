import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execGrade } from "../graders.ts";
import type { Benchmark, BenchTask, Grade, HarnessHint, Prediction } from "../lift/types.ts";
import { loadSuite, type LoadedTask } from "../suites.ts";

/**
 * One of our own L3 suites (evals/suites/<id>) served to the lift runner as a
 * benchmark, so a host agent (Claude Code, Codex) can be compared bare vs.
 * harnessed on it. Grading is the suite's own: the final work tree is copied
 * to a fresh directory, the hidden tests are added and run (`execGrade`), and
 * the agent never sees them. No Docker, no network: a simple, cheap eval.
 *
 * These are internal suites, written by us; their numbers are labelled as such
 * and never presented as a public benchmark.
 */

type Oracle = { spec?: { files?: Record<string, string> }; create?: Record<string, string>; edits?: { path: string; old: string; new: string }[] };

export class SuiteBenchmark implements Benchmark {
  readonly id: string;
  readonly version: string;
  private readonly suiteId: string;
  private readonly loaded: Map<string, LoadedTask>;
  private readonly command: string;

  constructor(suiteId: string) {
    const suite = loadSuite(suiteId);
    if (suite.spec.grader.type !== "exec") throw new Error(`suite ${suiteId}: only exec-graded suites can be served as a benchmark (got ${suite.spec.grader.type})`);
    this.suiteId = suiteId;
    this.id = `hk-${suiteId}`;
    this.version = `${suiteId}@${suite.spec.version}`;
    this.command = String(suite.spec.grader["command"]);
    this.loaded = new Map(suite.tasks.map((t) => [t.spec.id, t]));
  }

  async tasks(): Promise<BenchTask[]> {
    return [...this.loaded.values()].map((t) => ({ id: t.spec.id, prompt: String(t.spec.task), meta: { split: t.spec.split, suite: this.suiteId } }));
  }

  /** Coding tasks go to the coding harness, which runs its full spec → localize → implement → review flow. */
  harnessFor(_task: BenchTask): HarnessHint {
    return { name: "coding", input: {} };
  }

  /** The task's workspace, copied and committed, so the agent starts from a clean git tree. */
  async prepare(task: BenchTask, dir: string): Promise<string> {
    const ws = join(dir, "repo");
    cpSync(this.task(task.id).workspace, ws, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "eval@example.com");
    git("config", "user.name", "eval");
    git("add", "-A");
    git("commit", "-qm", "task");
    return ws;
  }

  /** The final work tree is the prediction; grading copies it, so later changes to the run dir cannot leak in. */
  async collect(task: BenchTask, ws: string, _finalText = ""): Promise<Prediction | null> {
    return { task: task.id, payload: { tree: ws } };
  }

  async grade(preds: Prediction[], _opts: { runId: string; outDir: string }): Promise<Grade[]> {
    const out: Grade[] = [];
    for (const p of preds) {
      const tree = (p.payload as { tree: string }).tree;
      const g = await execGrade({ tree, hiddenTests: join(this.task(p.task).hidden, "tests"), command: this.command });
      out.push({ task: p.task, pass: g.pass, status: g.pass ? "resolved" : "unresolved", details: g.details });
    }
    return out;
  }

  /** Known-good trees: the workspace with the oracle's spec files, created files and edits applied. */
  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    return tasks.map((bt) => {
      const t = this.task(bt.id);
      const o = JSON.parse(readFileSync(join(t.hidden, "oracle.json"), "utf8")) as Oracle;
      const tree = join(mkdtempSync(join(tmpdir(), "hk-suite-oracle-")), "repo");
      cpSync(t.workspace, tree, { recursive: true });
      const write = (rel: string, content: string) => {
        mkdirSync(dirname(join(tree, rel)), { recursive: true });
        writeFileSync(join(tree, rel), content);
      };
      for (const [rel, content] of Object.entries({ ...(o.spec?.files ?? {}), ...(o.create ?? {}) })) write(rel, content);
      for (const e of o.edits ?? []) {
        const file = join(tree, e.path);
        const before = existsSync(file) ? readFileSync(file, "utf8") : "";
        if (!before.includes(e.old)) throw new Error(`${bt.id}: oracle edit does not apply to ${e.path}`);
        writeFileSync(file, before.replace(e.old, e.new));
      }
      return { task: bt.id, payload: { tree } };
    });
  }

  private task(id: string): LoadedTask {
    const t = this.loaded.get(id);
    if (!t) throw new Error(`unknown task ${id} in suite ${this.suiteId}`);
    return t;
  }
}
