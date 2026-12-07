import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EVALS_DIR } from "../paths.ts";
import { ungroundedNumbers, unverifiableQuotes } from "../lift/guarantees.ts";
import { NotBuiltError, type Benchmark, type BenchTask, type Grade, type GuaranteeViolation, type Prediction } from "../lift/types.ts";

/**
 * BrowseComp-Plus (Chen et al. 2025; https://github.com/texttron/BrowseComp-Plus, MIT):
 * 830 BrowseComp questions over a FIXED, human-verified corpus of ~100K web
 * documents (Tevatron/browsecomp-plus-corpus), so retrieval is reproducible.
 *
 *   retriever  BM25 (default; documented): the official prebuilt Lucene index
 *              (Tevatron/browsecomp-plus-indexes bm25/) through the official
 *              BM25Searcher (pyserini LuceneSearcher, k1=0.9 b=0.4), top-5 hits with
 *              512-token snippets plus get_document, exactly the official MCP
 *              tool settings. Exposed as two shell commands in the workspace
 *              (`./search`, `./get_document`) so every agent gets the same tools.
 *   prompt     the official QUERY_TEMPLATE (search_agent/prompts.py), with one
 *              sentence telling the agent the tools are shell commands.
 *   grader     the OFFICIAL evaluator: scripts_evaluation/evaluate_with_openai.py
 *              (gpt-4.1 judge with the official GRADER_TEMPLATE; needs
 *              OPENAI_API_KEY) or scripts_evaluation/evaluate_run.py (Qwen3-32B
 *              judge via vLLM; needs a GPU). We do not reimplement the judge.
 */

export const BCP_DIR = join(EVALS_DIR, "external", "browsecomp-plus");

const QUERY_TEMPLATE = (q: string) =>
  [
    "You are a deep research agent. You need to answer the given question by interacting with a search engine, using the search and get_document tools provided. Please perform reasoning and use the tools step by step, in an interleaved manner. You may use the search and get_document tools multiple times.",
    "The tools are shell commands in your working directory: `./search \"<query>\"` returns the top 5 documents (docid, score, snippet) and `./get_document <docid>` returns a full document.",
    "",
    `Question: ${q}`,
    "",
    "Your response should be in the following format:",
    "Explanation: {your explanation for your final answer. For this explanation section only, you should cite your evidence documents inline by enclosing their docids in square brackets [] at the end of sentences. For example, [20].}",
    "Exact Answer: {your succinct, final answer}",
    "Confidence: {your confidence score between 0% and 100% for your answer}",
  ].join("\n");

export type BcpOptions = { home?: string; judge?: "openai" | "qwen"; judgeModel?: string };
type LogRow = { tool: string; docids: string[]; texts: string[] };

export class BrowseCompPlus implements Benchmark {
  readonly id = "browsecomp-plus";
  readonly version: string;
  readonly home: string;
  private readonly judge: "openai" | "qwen";
  private readonly judgeModel: string;

  constructor(opts: BcpOptions = {}) {
    this.home = opts.home ?? process.env["BCP_HOME"] ?? join(homedir(), "bench", "BrowseComp-Plus");
    this.judge = opts.judge ?? "openai";
    this.judgeModel = opts.judgeModel ?? "gpt-4.1";
    const r = spawnSync("git", ["-C", this.home, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
    this.version = `browsecomp-plus@${r.status === 0 ? r.stdout.trim() : "not-installed"}/bm25`;
  }

  private python(): string {
    const py = join(this.home, ".venv-hk", "bin", "python");
    if (!existsSync(py)) throw new NotBuiltError(`BrowseComp-Plus tooling not installed at ${this.home}; run evals/external/browsecomp-plus/setup.sh`);
    return py;
  }

  async tasks(): Promise<BenchTask[]> {
    const p = join(this.home, "data", "browsecomp_plus_decrypted.jsonl");
    if (!existsSync(p)) throw new NotBuiltError(`decrypted queries missing at ${p}; run evals/external/browsecomp-plus/setup.sh`);
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { query_id: string | number; query: string })
      .map((q) => ({ id: String(q.query_id), prompt: QUERY_TEMPLATE(q.query), meta: {} }));
  }

  async prepare(task: BenchTask, dir: string): Promise<string> {
    const ws = join(dir, "ws");
    mkdirSync(join(ws, ".bcp"), { recursive: true });
    const tool = join(BCP_DIR, "bcp_tool.py");
    const env = `BCP_HOME=${JSON.stringify(this.home)} BCP_LOG=${JSON.stringify(join(ws, ".bcp", "log.jsonl"))}`;
    for (const name of ["search", "get_document"]) {
      const p = join(ws, name);
      writeFileSync(p, `#!/usr/bin/env bash\n${env} exec ${JSON.stringify(this.python())} ${JSON.stringify(tool)} ${name} "$@"\n`);
      chmodSync(p, 0o755);
    }
    writeFileSync(join(ws, ".bcp", "query_id"), task.id);
    return ws;
  }

  private log(ws: string): LogRow[] {
    const p = join(ws, ".bcp", "log.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow) : [];
  }

  /** The official run-file format (one JSON per query). */
  async collect(task: BenchTask, ws: string, finalText: string): Promise<Prediction | null> {
    const log = this.log(ws);
    const counts: Record<string, number> = {};
    for (const r of log) counts[r.tool] = (counts[r.tool] ?? 0) + 1;
    const retrieved = [...new Set(log.flatMap((r) => r.docids))];
    return {
      task: task.id,
      payload: { query_id: task.id, tool_call_counts: counts, status: finalText.trim() ? "completed" : "incomplete", retrieved_docids: retrieved, result: [{ type: "output_text", output: finalText }] },
    };
  }

  guarantees(_task: BenchTask, ws: string, _p: Prediction | null, finalText: string): GuaranteeViolation[] {
    const sources = this.log(ws).flatMap((r) => r.texts);
    return [...ungroundedNumbers(finalText, sources), ...unverifiableQuotes(finalText, sources)];
  }

  async grade(preds: Prediction[], opts: { runId: string; outDir: string }): Promise<Grade[]> {
    const runDir = join(opts.outDir, "run");
    const evalDir = join(opts.outDir, "evals");
    mkdirSync(runDir, { recursive: true });
    for (const p of preds) writeFileSync(join(runDir, `${p.task}.json`), JSON.stringify(p.payload, null, 2));
    let script: string[];
    if (this.judge === "openai") {
      if (!process.env["OPENAI_API_KEY"]) throw new NotBuiltError("BrowseComp-Plus grading uses the official judge: set OPENAI_API_KEY for scripts_evaluation/evaluate_with_openai.py (gpt-4.1), or use judge=qwen on a GPU host");
      script = ["scripts_evaluation/evaluate_with_openai.py", "--input_dir", runDir, "--eval_dir", evalDir, "--model", this.judgeModel];
    } else {
      script = ["scripts_evaluation/evaluate_run.py", "--input_dir", runDir, "--eval_dir", evalDir];
    }
    const r = spawnSync(this.python(), script, { cwd: this.home, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    writeFileSync(join(opts.outDir, "official-evaluator.log"), `${r.stdout}\n${r.stderr}`);
    const verdicts = new Map<string, boolean | null>();
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const f of readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(join(d, f.name));
        else if (f.name.endsWith("_eval.json")) {
          const e = JSON.parse(readFileSync(join(d, f.name), "utf8")) as { query_id?: string | number; judge_result?: { correct?: boolean }; correct?: boolean };
          verdicts.set(String(e.query_id ?? f.name.replace(/_eval\.json$/, "")), e.judge_result?.correct ?? e.correct ?? null);
        }
      }
    };
    walk(evalDir);
    return preds.map((p) => {
      const v = verdicts.get(p.task);
      return { task: p.task, pass: v === true, status: v === undefined || v === null ? "not judged" : v ? "correct" : "incorrect", details: { judge: this.judge === "openai" ? `openai:${this.judgeModel}` : "qwen3-32b" } };
    });
  }

  /** Gold answers in the official output format: a check on the judge wiring (needs the judge to grade). */
  async oracle(tasks: BenchTask[]): Promise<Prediction[]> {
    const p = join(this.home, "data", "browsecomp_plus_decrypted.jsonl");
    const answers = new Map(readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { query_id: string | number; answer: string }).map((q) => [String(q.query_id), q.answer]));
    return tasks.map((t) => ({ task: t.id, payload: { query_id: t.id, tool_call_counts: {}, status: "completed", retrieved_docids: [], result: [{ type: "output_text", output: `Explanation: gold answer (oracle sanity check).\nExact Answer: ${answers.get(t.id) ?? ""}\nConfidence: 100%` }] } }));
  }
}
