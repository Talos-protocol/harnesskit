import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HARNESS_MANAGED_PATHS, LOCAL_CORPUS, LOCAL_ISSUES } from "../util.ts";
import { EVALS_DIR } from "../paths.ts";
import type { Benchmark, BenchTask, Grade, HarnessHint, Prediction } from "../lift/types.ts";

/**
 * Public benchmarks, one per harness, that run on a CPU box with no Docker
 * (a Kaggle kernel) and grade deterministically:
 *
 *   coding    Aider Polyglot, Python   (Aider-AI/polyglot-benchmark; Exercism, MIT)
 *   triage    SWE-bench Lite, file localization (princeton-nlp/SWE-bench_Lite, MIT)
 *   research  MuSiQue-Ans dev          (Trivedi et al., TACL 2022, CC BY 4.0)
 *   multi     ClassEval                (FudanSELab/ClassEval, MIT)
 *
 * Data is vendored under evals/external/data/ by build_public.py from pinned
 * revisions (SOURCES.json). Both arms of a lift experiment get the same
 * workspace and the same prompt; the harnessed prediction is what the
 * HarnessKit run recorded when it got that far, otherwise the same output
 * files bare writes. Grading never runs inside the agent's workspace.
 */

export const PUBLIC_DATA = join(EVALS_DIR, "external", "data");
const PYTHON = process.env["HK_PYTHON"] ?? "python3";
const PYPROJECT = '[project]\nname = "task"\nversion = "0.0.0"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n';
const readJsonl = <T>(p: string): T[] =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);

function initRepo(ws: string): void {
  const git = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "eval@example.com");
  git("config", "user.name", "eval");
  git("add", "-A");
  git("commit", "-qm", "task", "--allow-empty");
}

/** Files of a work tree, minus VCS, dependencies and host-installed harness files: the gradeable answer. */
function treeFiles(ws: string, only?: (rel: string) => boolean): Record<string, string> {
  const listed = execFileSync("git", ["-C", ws, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  const managed = (rel: string) => ["node_modules", "__pycache__", ".pytest_cache"].includes(rel.split("/")[0]!) || HARNESS_MANAGED_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`));
  const files: Record<string, string> = {};
  for (const rel of new Set(listed.split("\0").filter(Boolean))) {
    if (managed(rel) || (only && !only(rel)) || !existsSync(join(ws, rel))) continue;
    files[rel] = readFileSync(join(ws, rel), "utf8");
  }
  return files;
}

function materialize(files: Record<string, string>): string {
  const tree = mkdtempSync(join(tmpdir(), "hk-pub-grade-"));
  for (const [rel, content] of Object.entries(files)) {
    const file = resolve(tree, rel);
    if (!file.startsWith(`${tree}/`)) throw new Error(`prediction path escapes the tree: ${rel}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return tree;
}

/** Run one unittest module in `dir`. Passes only when it exits 0 and at least one test ran. */
export function unittestGrade(dir: string, module: string, timeoutMs = 120_000): { pass: boolean; details: Record<string, unknown> } {
  const r = spawnSync(PYTHON, ["-m", "unittest", module], { cwd: dir, encoding: "utf8", timeout: timeoutMs, env: { PATH: process.env["PATH"] ?? "", HOME: dir, PYTHONDONTWRITEBYTECODE: "1", LANG: "C.UTF-8" } });
  const outText = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const ran = Number(/^Ran (\d+) tests?/m.exec(outText)?.[1] ?? 0);
  const failed = /^FAILED \((.*)\)$/m.exec(outText)?.[1] ?? null;
  const timedOut = r.error !== undefined && /ETIMEDOUT/.test(String(r.error));
  return { pass: r.status === 0 && ran > 0 && !failed, details: { exit_code: r.status, timed_out: timedOut, tests_ran: ran, failed, output_tail: outText.slice(-1200) } };
}

function verdict(task: string, pass: boolean, details: Record<string, unknown>): Grade {
  return { task, pass, status: pass ? "resolved" : "unresolved", details };
}

/* ------------------------------ Aider Polyglot ----------------------------- */

type ExerciseConfig = { files: { solution: string[]; test: string[]; example: string[] } };

/**
 * Aider's polyglot benchmark, Python exercises (34). The prompt is Aider's
 * (instructions, then "Use the above instructions to modify the supplied
 * files: …"). Tests stay hidden, as in Aider's first try; the agent may write
 * its own. Pass = the exercise's unittest module passes on the final solution
 * files (Aider's pass_rate_1 setting: no test output shown to the model).
 */
export class AiderPolyglotPython implements Benchmark {
  readonly id = "aider-polyglot-python";
  readonly version = "polyglot-benchmark@7e0611e/python";
  private readonly dir = join(PUBLIC_DATA, "aider-polyglot-python");

  private conf(id: string): ExerciseConfig {
    return JSON.parse(readFileSync(join(this.dir, id, ".meta", "config.json"), "utf8")) as ExerciseConfig;
  }

  async tasks(): Promise<BenchTask[]> {
    return readdirSync(this.dir)
      .filter((d) => existsSync(join(this.dir, d, ".meta", "config.json")))
      .sort()
      .map((id) => {
        const docs = ["introduction.md", "instructions.md", "instructions.append.md"].map((f) => join(this.dir, id, ".docs", f)).filter(existsSync);
        const instructions = docs.map((f) => readFileSync(f, "utf8").trim()).join("\n\n");
        const files = this.conf(id).files.solution.join(" ");
        const prompt = `${instructions}\n\n####\n\nUse the above instructions to modify the supplied files: ${files}\nDon't change the names of existing functions or classes, as they may be referenced from other code like unit tests, etc.\nOnly use standard libraries, don't suggest installing any packages.`;
        return { id, prompt, meta: { language: "python" } };
      });
  }

  harnessFor(_task: BenchTask): HarnessHint {
    return { name: "coding", input: {} };
  }

  async prepare(task: BenchTask, dir: string): Promise<string> {
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    for (const f of this.conf(task.id).files.solution) cpSync(join(this.dir, task.id, f), join(ws, f));
    writeFileSync(join(ws, "pyproject.toml"), PYPROJECT);
    initRepo(ws);
    return ws;
  }

  async collect(task: BenchTask, ws: string, _finalText = ""): Promise<Prediction | null> {
    const sol = new Set(this.conf(task.id).files.solution);
    return { task: task.id, payload: { files: treeFiles(ws, (rel) => sol.has(rel)) } };
  }

  async grade(preds: Prediction[], _opts?: { runId: string; outDir: string }): Promise<Grade[]> {
    return preds.map((p) => {
      const conf = this.conf(p.task);
      const tree = materialize((p.payload as { files: Record<string, string> }).files ?? {});
      try {
        for (const t of conf.files.test) cpSync(join(this.dir, p.task, t), join(tree, t));
        const g = unittestGrade(tree, conf.files.test[0]!.replace(/\.py$/, "").replace(/\//g, "."));
        return verdict(p.task, g.pass, g.details);
      } finally {
        rmSync(tree, { recursive: true, force: true });
      }
    });
  }

  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    return tasks.map((t) => {
      const conf = this.conf(t.id);
      return { task: t.id, payload: { files: { [conf.files.solution[0]!]: readFileSync(join(this.dir, t.id, conf.files.example[0]!), "utf8") } } };
    });
  }
}

/* --------------------------- SWE-bench Lite (loc) -------------------------- */

type SweRow = { instance_id: string; repo: string; base_commit: string; problem_statement: string; created_at: string; gold_files: string[] };
export type FetchRepo = (repo: string, sha: string, dest: string) => Promise<void>;

/** The repository at `sha` from GitHub's tarball endpoint, cached by repo and commit. */
export const codeloadRepo: FetchRepo = async (repo, sha, dest) => {
  const cache = join(process.env["HK_REPO_CACHE"] ?? join(homedir(), ".cache", "harnesskit", "repos"));
  mkdirSync(cache, { recursive: true });
  const tgz = join(cache, `${repo.replace("/", "__")}@${sha}.tar.gz`);
  if (!existsSync(tgz)) execFileSync("curl", ["-fsSL", "--retry", "3", "-o", `${tgz}.part`, `https://codeload.github.com/${repo}/tar.gz/${sha}`], { stdio: "ignore" }), execFileSync("mv", [`${tgz}.part`, tgz]);
  mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", dest, "--strip-components=1"], { stdio: "ignore" });
};

const normPath = (p: string) => p.trim().replace(/^(?:\.\/|a\/|b\/)/, "").replace(/:\d+(?:-\d+)?(?::\d+)?$/, "").replace(/#.*$/, "");

/**
 * SWE-bench Lite as a localization benchmark (the LocAgent / Agentless
 * file-level setting): given the issue and the repository at its base commit,
 * name the files to change. Pass = the top-ranked file is one the gold patch
 * changes (Acc@1); Acc@3 and Acc@5 are reported. No Docker: only the source tree.
 */
export class SweBenchLiteLoc implements Benchmark {
  readonly id = "swe-bench-lite-loc";
  readonly version = "SWE-bench_Lite@6ec7bb89/test/file-localization";
  private readonly rows: Map<string, SweRow>;
  private readonly fetchRepo: FetchRepo;

  constructor(opts: { fetchRepo?: FetchRepo } = {}) {
    this.rows = new Map(readJsonl<SweRow>(join(PUBLIC_DATA, "swe-bench-lite-loc", "tasks.jsonl")).map((r) => [r.instance_id, r]));
    this.fetchRepo = opts.fetchRepo ?? codeloadRepo;
  }

  private row(id: string): SweRow {
    const r = this.rows.get(id);
    if (!r) throw new Error(`unknown SWE-bench Lite instance ${id}`);
    return r;
  }

  async tasks(): Promise<BenchTask[]> {
    return [...this.rows.values()].map((r) => ({
      id: r.instance_id,
      prompt: [
        `Issue ${r.instance_id} was reported against this repository (${r.repo}); the checkout is at the commit where it was reported. The issue is also in ${LOCAL_ISSUES}.`,
        "",
        "<issue>",
        r.problem_statement.trim(),
        "</issue>",
        "",
        "Find the source files that must be changed to fix this issue. Investigate the code; do not modify it.",
        'Write your answer to localization.json in the repository root: {"files": ["path/relative/to/repo.py", ...]}, most likely first, at most 5 files.',
      ].join("\n"),
      meta: { repo: r.repo },
    }));
  }

  harnessFor(task: BenchTask): HarnessHint {
    return { name: "triage", input: { issue: task.id } };
  }

  async prepare(task: BenchTask, dir: string): Promise<string> {
    const r = this.row(task.id);
    const ws = join(dir, "repo");
    await this.fetchRepo(r.repo, r.base_commit, ws);
    mkdirSync(join(ws, ".harnesskit", "issues"), { recursive: true });
    const title = r.problem_statement.trim().split("\n")[0]!.slice(0, 200);
    writeFileSync(join(ws, LOCAL_ISSUES), JSON.stringify({ issues: [{ id: r.instance_id, title, body: r.problem_statement, labels: [], state: "open", created_at: r.created_at }], comments: [] }, null, 2) + "\n");
    initRepo(ws);
    return ws;
  }

  async collect(task: BenchTask, ws: string, _finalText = ""): Promise<Prediction | null> {
    const kase = latestCase(ws, ["root_cause"]);
    const hyps = kase && Array.isArray(kase["root_cause"]) ? (kase["root_cause"] as { locations?: string[] }[]) : [];
    const fromHarness = [...new Set(hyps.flatMap((h) => (h.locations ?? []).map(normPath)).filter(Boolean))];
    if (fromHarness.length) return { task: task.id, payload: { source: "harness", files: fromHarness.slice(0, 5) } };
    try {
      const f = JSON.parse(readFileSync(join(ws, "localization.json"), "utf8")) as { files?: unknown };
      const files = Array.isArray(f.files) ? [...new Set(f.files.map((x) => normPath(String(x))).filter(Boolean))] : [];
      return { task: task.id, payload: { source: files.length ? "file" : "none", files: files.slice(0, 5) } };
    } catch {
      return { task: task.id, payload: { source: "none", files: [] } };
    }
  }

  async grade(preds: Prediction[], _opts?: { runId: string; outDir: string }): Promise<Grade[]> {
    return preds.map((p) => {
      const gold = new Set(this.row(p.task).gold_files);
      const files = ((p.payload as { files?: string[] }).files ?? []).map(normPath);
      const hitAt = (k: number) => files.slice(0, k).some((f) => gold.has(f));
      return verdict(p.task, hitAt(1), { acc_at_1: hitAt(1), acc_at_3: hitAt(3), acc_at_5: hitAt(5), predicted: files, gold: [...gold], source: (p.payload as { source?: string }).source });
    });
  }

  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    return tasks.map((t) => ({ task: t.id, payload: { source: "oracle", files: this.row(t.id).gold_files } }));
  }
}

/* -------------------------------- MuSiQue-Ans ------------------------------- */

type MqRow = { id: string; question: string; answer: string; answer_aliases: string[]; paragraphs: { idx: number; title: string; text: string }[] };

/** SQuAD/MuSiQue answer normalization: lowercase, drop punctuation and articles, collapse whitespace. */
export function normalizeAnswer(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\b(a|an|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** MuSiQue's official answer metrics: max over the gold answer and its aliases of exact match and token F1. */
export function answerScores(pred: string, golds: string[]): { em: number; f1: number } {
  const p = normalizeAnswer(pred);
  let em = 0;
  let f1 = 0;
  for (const g of golds) {
    const gn = normalizeAnswer(g);
    if (p === gn) em = 1;
    const pt = p.split(" ").filter(Boolean);
    const gt = gn.split(" ").filter(Boolean);
    const counts = new Map<string, number>();
    for (const t of gt) counts.set(t, (counts.get(t) ?? 0) + 1);
    let same = 0;
    for (const t of pt) {
      const c = counts.get(t) ?? 0;
      if (c > 0) {
        same++;
        counts.set(t, c - 1);
      }
    }
    if (same > 0) {
      const prec = same / pt.length;
      const rec = same / gt.length;
      f1 = Math.max(f1, (2 * prec * rec) / (prec + rec));
    }
  }
  return { em, f1: Math.round(f1 * 10000) / 10000 };
}

const ANSWER_LINE = /^\s*(?:[*_#>\s-]*)answer\s*[*_]*\s*[:：]\s*[*_]*\s*(.+?)\s*[*_]*\s*$/im;

/**
 * The short answer without the research harness's citation markers. Its citations gate makes every
 * factual line of a report cite a claim, the "Answer:" line included ("March 11, 2011 [c2]"); the
 * marker is not part of the answer. Found in hybrid-pilot-research-claude-code (2026-12-10), where it
 * turned nine correct host-mode answers into exact-match failures.
 */
export function cleanAnswer(a: string): string {
  return a.replace(/\s*\[c\d+(?:\s*[,;]\s*c\d+)*\]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * MuSiQue-Ans (answerable multi-hop QA, 2–4 hops): each question comes with 20
 * paragraphs, most of them distractors. The paragraphs are the offline corpus
 * (sources/*.md for reading, .harnesskit/corpus.json for the research server).
 * Pass = exact match after the official normalization against the answer or an
 * alias; F1 is reported.
 */
export class MusiqueAns implements Benchmark {
  readonly id: string;
  readonly version: string;
  private readonly rows: Map<string, MqRow>;

  /**
   * `n` questions from the vendored sample (ordered by a salted hash fixed in
   * build_public.py): 30 is the sample the first experiments registered
   * ("musique-ans"); larger sizes are their own benchmark id ("musique-ans-200")
   * and always start with those same 30.
   */
  constructor(n = 30) {
    const all = readJsonl<MqRow>(join(PUBLIC_DATA, "musique-ans", "tasks.jsonl"));
    if (n > all.length) throw new Error(`musique-ans: ${n} questions asked, ${all.length} vendored (raise MUSIQUE_N in build_public.py)`);
    this.id = n === 30 ? "musique-ans" : `musique-ans-${n}`;
    this.version = `musique_ans_v1.0_dev@bdsaglam/22873a40/sample${n}`;
    this.rows = new Map(all.slice(0, n).map((r) => [r.id, r]));
  }

  private row(id: string): MqRow {
    const r = this.rows.get(id);
    if (!r) throw new Error(`unknown MuSiQue question ${id}`);
    return r;
  }

  static url(id: string, idx: number): string {
    return `https://paragraphs.musique.invalid/${encodeURIComponent(id)}/${idx}`;
  }

  async tasks(): Promise<BenchTask[]> {
    return [...this.rows.values()].map((r) => ({
      id: r.id,
      prompt: [
        `Question: ${r.question}`,
        "",
        "Answer only from the paragraphs in sources/ (one file per paragraph; the same paragraphs are in .harnesskit/corpus.json). There is no web access. Most paragraphs are distractors; the question may need several hops.",
        "Write only the final short answer (a name, date, number or short phrase) to ANSWER.txt.",
      ].join("\n"),
      meta: { hops: r.id.split("__")[0] },
    }));
  }

  harnessFor(task: BenchTask): HarnessHint {
    return { name: "research", input: { question: `${this.row(task.id).question} Answer only from the given paragraphs, and state the final short answer on its own line as "Answer: <short answer>".` } };
  }

  async prepare(task: BenchTask, dir: string): Promise<string> {
    const r = this.row(task.id);
    const ws = join(dir, "repo");
    mkdirSync(join(ws, ".harnesskit"), { recursive: true });
    mkdirSync(join(ws, "sources"), { recursive: true });
    const docs = r.paragraphs.map((p) => ({ url: MusiqueAns.url(r.id, p.idx), title: p.title, text: p.text, type: "primary" }));
    writeFileSync(join(ws, LOCAL_CORPUS), JSON.stringify(docs, null, 2) + "\n");
    docs.forEach((d, i) => writeFileSync(join(ws, "sources", `${String(i).padStart(2, "0")}.md`), `URL: ${d.url}\nTitle: ${d.title}\n\n---\n\n${d.text}\n`));
    initRepo(ws);
    return ws;
  }

  async collect(task: BenchTask, ws: string, finalText = ""): Promise<Prediction | null> {
    // A run that recorded its short answer as a field (research adaptive strategy) is read from that field.
    const answered = latestCase(ws, ["answer"]);
    if (answered && cleanAnswer(String(answered["answer"]))) return { task: task.id, payload: { source: "harness", answer: cleanAnswer(String(answered["answer"])) } };
    const kase = latestCase(ws, ["report"]);
    const fromReport = kase ? ANSWER_LINE.exec(String(kase["report"]))?.[1] : undefined;
    if (fromReport && cleanAnswer(fromReport)) return { task: task.id, payload: { source: "harness", answer: cleanAnswer(fromReport) } };
    const file = join(ws, "ANSWER.txt");
    if (existsSync(file)) {
      const a = cleanAnswer(readFileSync(file, "utf8").trim().split("\n")[0]!.replace(/^answer\s*:\s*/i, ""));
      if (a) return { task: task.id, payload: { source: "file", answer: a } };
    }
    const fromText = ANSWER_LINE.exec(finalText)?.[1];
    return { task: task.id, payload: { source: fromText ? "final-text" : "none", answer: fromText ? cleanAnswer(fromText) : null } };
  }

  async grade(preds: Prediction[], _opts?: { runId: string; outDir: string }): Promise<Grade[]> {
    return preds.map((p) => {
      const r = this.row(p.task);
      const a = (p.payload as { answer?: string | null }).answer;
      const s = a ? answerScores(a, [r.answer, ...r.answer_aliases]) : { em: 0, f1: 0 };
      return verdict(p.task, s.em === 1, { em: s.em, f1: s.f1, answer: a ?? null, gold: r.answer, source: (p.payload as { source?: string }).source });
    });
  }

  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    return tasks.map((t) => ({ task: t.id, payload: { source: "oracle", answer: this.row(t.id).answer } }));
  }
}

/* --------------------------------- ClassEval -------------------------------- */

type CeRow = { task_id: string; class_name: string; import_statement: string[]; skeleton: string; test: string; solution_code: string; stdlib_only: boolean };

/**
 * Tasks whose reference solution fails its own tests outside the authors'
 * environment, so they cannot tell a right answer from a wrong one:
 * ClassEval_17 (expects events relative to the date the tests were written),
 * ClassEval_31 (exact float comparison of a correlation coefficient),
 * ClassEval_48 (reverse DNS lookup of a host, needs that network).
 */
export const CLASSEVAL_EXCLUDED = ["ClassEval_17", "ClassEval_31", "ClassEval_48"];

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase();

/**
 * ClassEval (class-level code generation): implement every method of a class
 * from its skeleton and docstrings. The multi harness decomposes it into
 * tasks for Coding Agents and merges them; bare implements it in one loop.
 * Pass = the class's unittest suite passes (imports + class + tests, as
 * ClassEval runs it). Only classes whose solution and tests use the standard
 * library alone are served, so grading does not depend on installed packages,
 * minus CLASSEVAL_EXCLUDED (85 tasks).
 */
export class ClassEval implements Benchmark {
  readonly id = "classeval";
  readonly version = "ClassEval@fef204b3/stdlib-only";
  private readonly rows: Map<string, CeRow>;

  constructor() {
    this.rows = new Map(
      readJsonl<CeRow>(join(PUBLIC_DATA, "classeval", "tasks.jsonl"))
        .filter((r) => r.stdlib_only && !CLASSEVAL_EXCLUDED.includes(r.task_id))
        .map((r) => [r.task_id, r]),
    );
  }

  private row(id: string): CeRow {
    const r = this.rows.get(id);
    if (!r) throw new Error(`unknown ClassEval task ${id}`);
    return r;
  }

  private file(r: CeRow): string {
    return `${snake(r.class_name)}.py`;
  }

  async tasks(): Promise<BenchTask[]> {
    return [...this.rows.values()].map((r) => ({
      id: r.task_id,
      prompt: `Implement every method of the class ${r.class_name} in ${this.file(r)}, following its docstrings and examples. Keep the class name, method names and signatures. Use only the Python standard library.`,
      meta: { class: r.class_name },
    }));
  }

  harnessFor(task: BenchTask): HarnessHint {
    return { name: "multi", input: { goal: task.prompt } };
  }

  async prepare(task: BenchTask, dir: string): Promise<string> {
    const r = this.row(task.id);
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, this.file(r)), r.skeleton.endsWith("\n") ? r.skeleton : `${r.skeleton}\n`);
    writeFileSync(join(ws, "pyproject.toml"), PYPROJECT);
    initRepo(ws);
    return ws;
  }

  /** Harnessed: the multi run's integration branch (what it merged); bare: the work tree. */
  async collect(task: BenchTask, ws: string, _finalText = ""): Promise<Prediction | null> {
    const file = this.file(this.row(task.id));
    const branches = execFileSync("git", ["-C", ws, "for-each-ref", "--format=%(refname:short)", "refs/heads/hk/*/integration"], { encoding: "utf8" }).split("\n").filter(Boolean);
    if (branches.length) {
      try {
        const content = execFileSync("git", ["-C", ws, "show", `${branches.at(-1)}:${file}`], { encoding: "utf8" });
        return { task: task.id, payload: { source: "integration-branch", files: { [file]: content } } };
      } catch {
        /* the file is not on the branch: fall through to the work tree */
      }
    }
    return { task: task.id, payload: { source: "worktree", files: treeFiles(ws, (rel) => rel === file) } };
  }

  async grade(preds: Prediction[], _opts?: { runId: string; outDir: string }): Promise<Grade[]> {
    return preds.map((p) => {
      const r = this.row(p.task);
      const tree = materialize((p.payload as { files: Record<string, string> }).files ?? {});
      try {
        const mod = this.file(r).replace(/\.py$/, "");
        writeFileSync(join(tree, "test_classeval.py"), `${r.import_statement.join("\n")}\nimport unittest\nfrom ${mod} import *\n\n${r.test}\n`);
        const g = unittestGrade(tree, "test_classeval");
        return verdict(p.task, g.pass, { ...g.details, source: (p.payload as { source?: string }).source });
      } finally {
        rmSync(tree, { recursive: true, force: true });
      }
    });
  }

  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    return tasks.map((t) => {
      const r = this.row(t.id);
      return { task: t.id, payload: { source: "oracle", files: { [this.file(r)]: `${r.import_statement.join("\n")}\n\n${r.solution_code}\n` } } };
    });
  }
}

/** The newest case file a harness run wrote in the workspace that has every key. */
export function latestCase(ws: string, keys: string[]): Record<string, unknown> | undefined {
  const runs = join(ws, ".harness", "runs");
  if (!existsSync(runs)) return undefined;
  const cases = readdirSync(runs)
    .map((r) => join(runs, r, "case.json"))
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const p of cases) {
    try {
      const c = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      if (keys.every((k) => c[k] !== undefined && c[k] !== null)) return c;
    } catch {
      /* a torn or foreign file is not a prediction */
    }
  }
  return undefined;
}
