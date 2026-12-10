import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnessBinary as resolveHarnessBinary } from "../../../harness/transport.ts";
import { LOCAL_ISSUES } from "../../util.ts";
import { repoRel } from "../../paths.ts";
import { findJournals, gateEventsOf, metricsOf } from "../../trajectory.ts";
import { PROVIDER_REFUSAL } from "../runner.ts";
import { NotBuiltError, type AgentRunner, type ConditionId, type GateEvent, type HarnessHint } from "../types.ts";

/**
 * Agent kind (c): the Rust harness engine (`harnesskit`, design doc 25).
 *
 *   bare       the kernel's loop with plain file and shell tools: the `bare` preset
 *              (no code index, no front-loaded context, no checks). It isolates what
 *              the domain layer adds from what the kernel's loop adds; the embedded
 *              agent's `bare` arm is still the plain-loop baseline.
 *   harnessed  the preset for the benchmark's harness (coding → solve, triage →
 *              locate, research → answer), or the preset or spec file the agent names.
 *
 * The engine writes the same journal events as the TypeScript loop, so usage,
 * cost and gate events are read from the journals exactly as for other agents.
 */


/** The harness names benchmarks use, as engine presets. */
const PRESET_FOR: Record<string, string> = { coding: "solve", triage: "locate", research: "answer", data: "analyze" };
const PRESETS = ["solve", "locate", "answer", "analyze", "bare"];

export type EngineOptions = {
  id: string;
  /** A preset, a benchmark harness name (coding, triage, research), or the path of a spec file. Default: the benchmark's harness. */
  harness?: string;
  /** A stronger model consulted when the run is stuck (and for a plan or a review when asked). */
  advisor?: string;
  plan?: boolean;
  review?: boolean;
  /** Model profile overrides (context_window, temperature, …) passed to the engine. */
  profile?: Record<string, unknown>;
  maxSteps?: number;
};

/** The engine binary: the same resolution as the TypeScript client of the engine. */
export function harnessBinary(): string {
  try {
    return resolveHarnessBinary();
  } catch (e) {
    throw new NotBuiltError(e instanceof Error ? e.message : String(e));
  }
}

/** The task text the engine's preset expects: the question or the report itself, without the file-writing instructions written for plain agents. */
export function engineTask(preset: string, prompt: string, workspace: string, hint?: HarnessHint): string {
  if (preset === "answer") {
    const q = (hint?.input as { question?: unknown } | undefined)?.question;
    // The benchmark appends an output-format sentence for report-writing harnesses; the preset has its own result schema.
    if (typeof q === "string" && q.trim()) return q.replace(/\s*Answer only from the given paragraphs.*$/s, "").trim();
  }
  if (preset === "locate") {
    const id = String((hint?.input as { issue?: unknown } | undefined)?.issue ?? "");
    try {
      const tracker = JSON.parse(readFileSync(join(workspace, LOCAL_ISSUES), "utf8")) as { issues?: { id: string; title?: string; body?: string }[] };
      const issue = (tracker.issues ?? []).find((i) => i.id === id);
      if (issue?.body) return issue.body.trim();
    } catch {
      /* no tracker file: fall through to the prompt */
    }
  }
  return prompt;
}

export class EngineAgent implements AgentRunner {
  readonly kind = "engine" as const;
  readonly id: string;
  private readonly o: EngineOptions;

  constructor(opts: EngineOptions) {
    this.id = opts.id;
    this.o = opts;
  }

  /** The preset or spec file for a condition. */
  harnessFor(condition: ConditionId, hint?: HarnessHint): string {
    if (condition === "bare") return "bare";
    const named = this.o.harness ?? hint?.name ?? "coding";
    return PRESET_FOR[named] ?? named;
  }

  async check(condition: ConditionId, model: string): Promise<void> {
    if (condition.startsWith("ablation:")) throw new NotBuiltError(`${condition}: the engine's ablations are harness specs (give the agent a spec file as its harness), not conditions`);
    const h = this.o.harness ? (PRESET_FOR[this.o.harness] ?? this.o.harness) : undefined;
    if (h && !PRESETS.includes(h) && !existsSync(h)) throw new NotBuiltError(`engine harness "${this.o.harness}" is neither a preset (${PRESETS.join(", ")}) nor a spec file`);
    // The engine knows which endpoints exist and which credentials each needs.
    const r = spawnSync(harnessBinary(), ["profile", "--model", model], { encoding: "utf8" });
    if (r.status !== 0) throw new NotBuiltError((r.stderr || "harnesskit could not use this model").trim().replace(/^harnesskit: /, ""));
  }

  async version(): Promise<string | null> {
    try {
      const r = spawnSync(harnessBinary(), ["--version"], { encoding: "utf8" });
      return r.status === 0 ? r.stdout.trim().replace(/\s+/g, "/") : null;
    } catch {
      return null;
    }
  }

  async run(opts: Parameters<AgentRunner["run"]>[0]) {
    const started = performance.now();
    const harness = this.harnessFor(opts.condition, opts.harness);
    const runId = `lift-${opts.task.id}-${opts.condition}-s${opts.seed}`.replace(/[^\w.-]+/g, "_");
    mkdirSync(opts.runDir, { recursive: true });
    const taskFile = join(opts.runDir, "engine-task.txt");
    writeFileSync(taskFile, opts.condition === "bare" ? opts.task.prompt : engineTask(harness, opts.task.prompt, opts.workspace, opts.harness));
    const args = ["run", "--harness", harness, "--root", opts.workspace, "--task-file", taskFile, "--model", opts.model, "--run-id", runId, "--seed", String(opts.seed)];
    if (this.o.advisor) args.push("--advisor", this.o.advisor);
    if (this.o.plan) args.push("--plan");
    if (this.o.review) args.push("--review");
    if (this.o.profile) args.push("--profile", JSON.stringify(this.o.profile));
    if (this.o.maxSteps) args.push("--max-steps", String(this.o.maxSteps));

    const out = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(harnessBinary(), args, { cwd: opts.workspace, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, opts.timeoutMs);
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-8000)));
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: `${stderr}\n${e.message}`, timedOut });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });

    let exit = "unknown";
    let finalText = "";
    let error: string | undefined;
    try {
      const r = JSON.parse(out.stdout) as { outcome?: string; reason?: string; final_text?: string; landed?: Record<string, unknown> | null };
      exit = r.outcome === "finished" ? "success" : (r.outcome ?? "unknown");
      // QA benchmarks read the answer from the final text when no file or case carries it.
      const answer = r.landed && typeof r.landed["answer"] === "string" ? `Answer: ${r.landed["answer"] as string}` : "";
      finalText = answer || r.final_text || r.reason || "";
      if (r.outcome === "error") error = r.reason || "the model endpoint failed";
      if (r.outcome === "refused") error = `${r.reason ?? "refused"}`;
    } catch {
      exit = "error";
      error = out.timedOut ? `harnesskit did not finish within ${Math.round(opts.timeoutMs / 1000)} s` : `harnesskit exited with ${out.code}: ${out.stderr.trim().split("\n").slice(-3).join(" | ")}`;
    }
    if (!error && exit !== "success" && PROVIDER_REFUSAL.test(finalText)) error = finalText;

    const journals = findJournals(opts.workspace);
    const m = metricsOf(journals, { real_usage: true });
    const gate_events: GateEvent[] = [];
    for (const j of journals) gate_events.push(...gateEventsOf(j));
    return {
      usage: { input_tokens: m.usage?.input_tokens ?? null, output_tokens: m.usage?.output_tokens ?? null, cached_input_tokens: m.usage?.cache_read_tokens ?? null, cost_usd: m.cost_usd },
      wall_ms: Math.round(performance.now() - started),
      exit,
      ...(error ? { error } : {}),
      final_text: finalText,
      trajectory: journals.map(repoRel),
      gate_events,
      agent_version: await this.version(),
    };
  }
}
