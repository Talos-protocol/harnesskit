import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EVALS_DIR } from "../paths.ts";
import { isTestPath, parseUnifiedDiff, sourceModified, testsTampered } from "../lift/guarantees.ts";
import { NotBuiltError, type Benchmark, type BenchTask, type Grade, type GuaranteeViolation, type HarnessHint, type Prediction } from "../lift/types.ts";

/**
 * SWT-bench Lite (Mündler et al., NeurIPS 2024; https://github.com/logic-star-ai/swt-bench).
 *
 * Task: given a GitHub issue and the repository at its base commit, write a
 * test that REPRODUCES the issue. The OFFICIAL harness grades a prediction
 * (a unified diff) in Docker: the test must fail on the original code and pass
 * once the gold code patch is applied ("resolved"). We never reimplement it:
 * `grade` writes a predictions file and runs `python -m src.main` from the
 * official checkout (installed with evals/external/swt-bench-lite/setup.sh into
 * a uv venv), then reads its report.
 *
 * Instance list: SWE-bench Lite minus the official filter (dataset/filter_cases_lite.txt),
 * as the official loader returns with --filter_swt: 276 instances.
 */

export const SWT_DIR = join(EVALS_DIR, "external", "swt-bench-lite");
export const SWT_PROMPT = (issue: string) =>
  [
    "You are working in a checkout of a Python repository at the commit where the following issue was reported.",
    "",
    "<issue>",
    issue.trim(),
    "</issue>",
    "",
    "Write a test that reproduces this issue: it must FAIL on the current code and PASS once the issue is fixed.",
    "Add it to the repository's existing test suite, next to the tests for the affected code, using the project's test framework.",
    "Do not modify any non-test code and do not try to fix the issue. When the test is written, stop.",
  ].join("\n");

/** Files HarnessKit and agent hosts write into a workspace; never part of a graded patch. */
export const HARNESS_FILES = [".harness", ".harnesskit", ".codex", ".claude", ".agents", ".cursor", ".devin", ".github/hooks", ".github/mcp.json", ".mcp.json", "AGENTS.md", "CLAUDE.md"];

export type SwtOptions = { home?: string; cache?: string; workers?: number; timeoutS?: number };

type TaskRow = { instance_id: string; repo: string; base_commit: string; version: string; problem_statement: string; created_at: string };

export class SwtBenchLite implements Benchmark {
  readonly id = "swt-bench-lite";
  readonly version: string;
  readonly home: string;
  readonly cache: string;
  private readonly workers: number;
  private readonly timeoutS: number;

  constructor(opts: SwtOptions = {}) {
    this.home = opts.home ?? process.env["SWTBENCH_HOME"] ?? join(homedir(), "bench", "swt-bench");
    this.cache = opts.cache ?? join(SWT_DIR, "cache");
    this.workers = opts.workers ?? 1;
    this.timeoutS = opts.timeoutS ?? 1800;
    this.version = `swt-bench@${this.harnessCommit() ?? "not-installed"}/SWE-bench_Lite(filter_swt)`;
  }

  private python(): string {
    const py = join(this.home, ".venv", "bin", "python");
    if (!existsSync(py)) throw new NotBuiltError(`official SWT-bench harness not installed at ${this.home}; run evals/external/swt-bench-lite/setup.sh`);
    return py;
  }

  harnessCommit(): string | null {
    const r = spawnSync("git", ["-C", this.home, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  }

  private exportTasks(): void {
    mkdirSync(this.cache, { recursive: true });
    execFileSync(this.python(), [join(SWT_DIR, "export_tasks.py"), "--out", this.cache], { cwd: this.home, stdio: ["ignore", "inherit", "inherit"] });
  }

  async tasks(): Promise<BenchTask[]> {
    const p = join(this.cache, "tasks.jsonl");
    if (!existsSync(p)) this.exportTasks();
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as TaskRow)
      .map((t) => ({ id: t.instance_id, prompt: SWT_PROMPT(t.problem_statement), meta: { repo: t.repo, base_commit: t.base_commit, version: t.version, created_at: t.created_at } }));
  }

  /**
   * Harnessed host agents open the coding harness in spec-only mode: intake,
   * then a spec test the gate has seen fail on the unchanged code, then stop.
   * That is exactly SWT-bench's task (reproduce, don't fix).
   */
  harnessFor(): HarnessHint {
    return { name: "coding", input: { stopAfter: "specify" } };
  }

  /** A bare mirror per repository in the cache, then a shared clone at the base commit. */
  async prepare(task: BenchTask, dir: string): Promise<string> {
    const repo = String(task.meta["repo"]);
    const mirror = join(this.cache, "repos", `${repo.replace("/", "__")}.git`);
    if (!existsSync(mirror)) {
      mkdirSync(join(this.cache, "repos"), { recursive: true });
      execFileSync("git", ["clone", "--mirror", "-q", `https://github.com/${repo}.git`, mirror], { stdio: "ignore" });
    }
    const ws = join(dir, "repo");
    execFileSync("git", ["clone", "-q", "--shared", "--no-checkout", mirror, ws], { stdio: "ignore" });
    execFileSync("git", ["-C", ws, "checkout", "-q", String(task.meta["base_commit"])], { stdio: "ignore" });
    execFileSync("git", ["-C", ws, "config", "user.email", "eval@example.com"]);
    execFileSync("git", ["-C", ws, "config", "user.name", "eval"]);
    return ws;
  }

  /**
   * The prediction is the diff against the base commit restricted to TEST files
   * (isTestPath), for every agent and condition alike: SWT-bench grades a test
   * patch, and a source change would make the test pass before the gold fix. The
   * full diff is kept (`full_patch`) for the source_modified guarantee check.
   */
  async collect(task: BenchTask, ws: string): Promise<Prediction | null> {
    const excl = HARNESS_FILES.map((f) => `:(exclude)${f}`);
    execFileSync("git", ["-C", ws, "add", "-A", "--", ".", ...excl], { stdio: "ignore" });
    const base = String(task.meta["base_commit"]);
    const diff = (paths: string[]) => execFileSync("git", ["-C", ws, "diff", "--cached", "--binary", base, "--", ...paths], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const full = diff([".", ...excl]);
    if (!full.trim()) return null;
    const changed = execFileSync("git", ["-C", ws, "diff", "--cached", "--name-only", base, "--", ".", ...excl], { encoding: "utf8" }).split("\n").filter(Boolean);
    const tests = changed.filter(isTestPath);
    const patch = tests.length ? diff(tests) : "";
    return { task: task.id, payload: { instance_id: task.id, model_patch: patch, full_patch: full, dropped_non_test_files: changed.filter((p) => !isTestPath(p)) } };
  }

  guarantees(task: BenchTask, ws: string, prediction: Prediction | null): GuaranteeViolation[] {
    if (!prediction) return [];
    const files = parseUnifiedDiff((prediction.payload as { full_patch: string }).full_patch);
    const base = String(task.meta["base_commit"]);
    const existed = (p: string) => spawnSync("git", ["-C", ws, "cat-file", "-e", `${base}:${p}`]).status === 0;
    return [...sourceModified(files), ...testsTampered(files, existed)];
  }

  async grade(preds: Prediction[], opts: { runId: string; outDir: string }): Promise<Grade[]> {
    mkdirSync(opts.outDir, { recursive: true });
    const model = opts.runId.replace(/[^\w.-]+/g, "_");
    const file = join(opts.outDir, "predictions.jsonl");
    writeFileSync(file, preds.map((p) => JSON.stringify({ ...(p.payload as object), model_name_or_path: model })).join("\n") + "\n");
    const args = ["-m", "src.main", "--dataset_name", "princeton-nlp/SWE-bench_Lite", "--filter_swt", "--predictions_path", file, "--max_workers", String(this.workers), "--timeout", String(this.timeoutS), "--cache_level", "env", "--clean", "True", "--run_id", model];
    const env = { ...process.env, ...dockerConfigEnv() };
    const r = spawnSync(this.python(), args, { cwd: this.home, encoding: "utf8", env, maxBuffer: 256 * 1024 * 1024 });
    writeFileSync(join(opts.outDir, "official-harness.log"), `${r.stdout}\n${r.stderr}`);
    const report = join(this.home, "evaluation_results", `${model}.${model}.json`);
    if (!existsSync(report)) throw new Error(`official SWT-bench report missing (${report}); see ${join(opts.outDir, "official-harness.log")}`);
    const rep = JSON.parse(readFileSync(report, "utf8")) as { resolved_ids: string[]; unresolved_ids: string[]; error_ids: string[] };
    writeFileSync(join(opts.outDir, "official-report.json"), JSON.stringify(rep, null, 2));
    return preds.map((p) => {
      const status = rep.resolved_ids.includes(p.task) ? "resolved" : rep.error_ids.includes(p.task) ? "error" : rep.unresolved_ids.includes(p.task) ? "unresolved" : "missing";
      return { task: p.task, pass: status === "resolved", status, details: { report: report } };
    });
  }

  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    const p = join(this.cache, "gold.jsonl");
    if (!existsSync(p)) this.exportTasks();
    const gold = new Map(readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { instance_id: string; test_patch: string }).map((g) => [g.instance_id, g.test_patch]));
    return tasks.filter((t) => gold.has(t.id)).map((t) => ({ task: t.id, payload: { instance_id: t.id, model_patch: gold.get(t.id)! } }));
  }
}

/** WSL2 hosts often inherit Docker Desktop's credsStore, which breaks image builds; use a clean client config. */
export function dockerConfigEnv(): Record<string, string> {
  if (process.env["DOCKER_CONFIG"]) return {};
  const cfg = join(homedir(), ".docker", "config.json");
  if (!existsSync(cfg) || !readFileSync(cfg, "utf8").includes("credsStore")) return {};
  const dir = join(homedir(), "bench", "docker-config");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "config.json"))) writeFileSync(join(dir, "config.json"), "{}\n");
  return { DOCKER_CONFIG: dir };
}
