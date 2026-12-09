import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelAdapter } from "../../../core/types.ts";
import { DurableContext } from "../../../durable/context.ts";
import { FileJournalStore } from "../../../durable/journal.ts";
import { HARNESS_VERSION as CODING_VERSION, runCodingAgent } from "../../../harnesses/coding/index.ts";
import { runCodingCandidates } from "../../../recipes/coding/candidates.ts";
import { HARNESS_VERSION as MULTI_VERSION, runMultiAgent } from "../../../recipes/multi/index.ts";
import { HARNESS_VERSION as RESEARCH_VERSION, runResearchAgent } from "../../../recipes/research/index.ts";
import { FixtureSources } from "../../../recipes/research/sources.ts";
import { HARNESS_VERSION as TRIAGE_VERSION, runTriageAgent } from "../../../recipes/triage/index.ts";
import { LocalIssueTracker } from "../../../recipes/triage/tracker.ts";
import { LOCAL_CORPUS, LOCAL_ISSUES, LOCAL_OBSERVABILITY } from "../../../serve/resources.ts";
import { runLoop } from "../../../runtime/loop.ts";
import { LocalSandbox } from "../../../sandbox/sandbox.ts";
import { codeTools } from "../../../tools/code.ts";
import { findJournals, metricsOf } from "../../trajectory.ts";
import { repoRel } from "../../paths.ts";
import { PROVIDER_REFUSAL } from "../runner.ts";
import { NotBuiltError, type AgentRunner, type ConditionId, type GateEvent } from "../types.ts";

/**
 * Agent kind (a): our embedded loop.
 *
 *   bare       runLoop with the SAME tools the recipe gives the model (code_view /
 *              code_edit / code_create / shell_run) and one plain instruction, no
 *              phases, gates or guards. Ends when the model stops calling tools.
 *   harnessed  the HarnessKit recipe the benchmark names (`harnessFor`): coding,
 *              triage (on the workspace's tracker and recorded observability) or
 *              research (on the workspace's recorded corpus, no web).
 *   ablation:* needs per-component switches in the recipe API; the current recipe
 *              exposes none, so these conditions fail fast with NotBuiltError.
 *
 * The model adapter is resolved per provider. Anthropic has an adapter today;
 * other providers come from ts/src/adapters/ (built in a parallel wave) and are
 * loaded dynamically, so this file never edits or hard-imports them.
 */

const BARE_SYSTEM = [
  "You are a software engineering agent working in a repository checkout.",
  "Use the tools to inspect files, edit them and run commands. When the task is done, reply with a short summary and stop calling tools.",
].join("\n");

const VERSIONS: Record<string, string> = { coding: CODING_VERSION, triage: TRIAGE_VERSION, research: RESEARCH_VERSION, multi: MULTI_VERSION };

export async function resolveAdapter(model: string): Promise<ModelAdapter> {
  const provider = model.split(":")[0];
  if (provider === "openai-compatible" || provider === "oai-compat") {
    // Any OpenAI-compatible endpoint, including the Kaggle model proxy (`openai-compatible:kaggle/<provider>/<model>`).
    const { adapterFor, MissingApiKeyError } = await import("../../../adapters/index.ts");
    try {
      return await adapterFor(model);
    } catch (e) {
      if (e instanceof MissingApiKeyError || /is not set/.test(String((e as Error).message))) throw new NotBuiltError((e as Error).message);
      throw e;
    }
  }
  if (provider === "anthropic") {
    if (!process.env["ANTHROPIC_API_KEY"]) throw new NotBuiltError("anthropic models need ANTHROPIC_API_KEY");
    const { AnthropicAdapter } = await import("../../../adapters/anthropic.ts");
    return new AnthropicAdapter();
  }
  // Adapters added under ts/src/adapters/<provider>.ts by the adapters wave; resolved at run time.
  const spec = `../../../adapters/${provider}.ts`;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(spec)) as Record<string, unknown>;
  } catch {
    throw new NotBuiltError(`no model adapter for provider "${provider}" yet (expected ts/src/adapters/${provider}.ts from the adapters wave)`);
  }
  const ctor = Object.values(mod).find((v) => typeof v === "function" && /Adapter$/.test((v as { name: string }).name)) as (new () => ModelAdapter) | undefined;
  if (!ctor) throw new NotBuiltError(`ts/src/adapters/${provider}.ts exports no *Adapter class`);
  return new ctor();
}

export type EmbeddedOptions = { id: string; recipe: string; maxSteps?: number; adapterFor?: (model: string) => Promise<ModelAdapter> };

export class EmbeddedAgent implements AgentRunner {
  readonly kind = "embedded" as const;
  readonly id: string;
  private recipe: string;
  private readonly maxSteps: number;
  private readonly adapterFor: (model: string) => Promise<ModelAdapter>;

  /** `<recipe>:<variant>`, e.g. "coding:adaptive": the recipe's strategy for the harnessed condition. */
  private readonly variant: string | undefined;

  constructor(opts: EmbeddedOptions) {
    this.id = opts.id;
    [this.recipe, this.variant] = opts.recipe.split(":") as [string, string | undefined];
    this.maxSteps = opts.maxSteps ?? 60;
    this.adapterFor = opts.adapterFor ?? resolveAdapter;
  }

  async check(condition: ConditionId, model: string): Promise<void> {
    if (!VERSIONS[this.recipe]) throw new NotBuiltError(`embedded recipe "${this.recipe}" has no lift driver yet (supported: ${Object.keys(VERSIONS).join(", ")})`);
    if (this.variant !== undefined && this.variant !== "adaptive" && !(this.recipe === "coding" && /^candidates\d*$/.test(this.variant)) && !(this.recipe === "research" && this.variant === "evidence")) {
      // An unknown strategy would silently run the recipe's default (pipeline) strategy.
      throw new NotBuiltError(`embedded recipe "${this.recipe}" has no strategy "${this.variant}" (lab strategies such as adaptive2 were folded into adaptive at 0.7.0; rerun lab experiments from their recorded commit)`);
    }
    if (condition.startsWith("ablation:")) throw new NotBuiltError(`${condition}: the ${this.recipe} recipe (v${VERSIONS[this.recipe]}) exposes no per-component switches yet; ablations need the kernel/recipes API`);
    await this.adapterFor(model);
  }

  async version(): Promise<string | null> {
    return `harnesskit-ts/${this.recipe}${this.variant ? `:${this.variant}` : ""}@${VERSIONS[this.recipe] ?? "?"}`;
  }

  async run(opts: Parameters<AgentRunner["run"]>[0]) {
    const adapter = await this.adapterFor(opts.model);
    const started = performance.now();
    const runId = `lift-${opts.task.id}-${opts.condition}-s${opts.seed}`.replace(/[^\w.-]+/g, "_");
    const gate_events: GateEvent[] = [];
    let finalText = "";
    let exit = "unknown";
    let error: string | undefined;
    try {
      if (opts.condition === "bare") {
        const runDir = join(opts.workspace, ".harness", "runs", runId);
        const ctx = new DurableContext(new FileJournalStore(join(runDir, "journal.jsonl")), { runId });
        const sb = new LocalSandbox(opts.workspace);
        const res = await runLoop(ctx, {
          model: opts.model,
          adapter,
          system: BARE_SYSTEM,
          messages: [{ role: "user", parts: [{ type: "text", text: opts.task.prompt }] }],
          tools: codeTools(sb, { viewLog: null }), // includes shell_run
          budgets: { max_steps: this.maxSteps },
          max_output_tokens: 16_000,
          phase: "bare",
        });
        finalText = res.final_text;
        exit = res.outcome;
      } else if (opts.condition === "harnessed") {
        // The experiment's declared recipe decides the harness (a benchmark may serve several, e.g. ClassEval
        // for coding and multi); the benchmark's hint supplies the recipe's input.
        const recipe = this.recipe;
        const ws = opts.workspace;
        if (recipe === "triage") {
          const tracker = join(ws, LOCAL_ISSUES);
          const id = String((opts.harness?.input as { issue?: unknown } | undefined)?.issue ?? "");
          const issue = new LocalIssueTracker(tracker).get(id);
          if (!issue) throw new Error(`triage: issue ${id} is not in ${LOCAL_ISSUES}`);
          const obs = join(ws, LOCAL_OBSERVABILITY);
          const out = await runTriageAgent({ repo: ws, issue, trackerPath: tracker, ...(existsSync(obs) ? { observabilityFixture: obs } : {}), models: { main: opts.model, worker: opts.model }, adapter, runId, ...(this.variant === "adaptive" ? { strategy: "adaptive" as const } : {}) });
          exit = out.outcome;
          finalText = out.decision ? JSON.stringify(out.decision) : (out.reason ?? "");
        } else if (recipe === "research") {
          const input = (opts.harness?.input ?? {}) as { question?: string; today?: string };
          const corpus = join(ws, LOCAL_CORPUS);
          if (!existsSync(corpus)) throw new Error(`research: no recorded corpus at ${LOCAL_CORPUS}`);
          const strategy = this.variant === "adaptive" || this.variant === "evidence" ? { strategy: this.variant as "adaptive" | "evidence" } : {};
          const out = await runResearchAgent({ workdir: ws, question: String(input.question ?? opts.task.prompt), sources: new FixtureSources(corpus), models: { main: opts.model, worker: opts.model }, adapter, runId, ...(input.today ? { today: input.today } : {}), ...strategy });
          exit = out.outcome;
          finalText = out.report ?? out.reason ?? "";
        } else if (recipe === "multi") {
          const goal = String((opts.harness?.input as { goal?: unknown } | undefined)?.goal ?? opts.task.prompt);
          const out = await runMultiAgent({ repo: ws, goal, models: { main: opts.model, reviewer: opts.model, worker: opts.model }, adapter, runId, ...(this.variant === "adaptive" ? { strategy: "adaptive" as const } : {}) });
          exit = out.outcome;
          finalText = out.reason ?? `merged into ${out.integrationBranch ?? `hk/${runId}/integration`}`;
        } else {
          // coding:candidates[N] = N parallel adaptive runs with test-agreement selection (default 3).
          const cand = /^candidates(\d*)$/.exec(this.variant ?? "");
          const out = cand
            ? await runCodingCandidates({ repo: ws, task: opts.task.prompt, models: { main: opts.model, reviewer: opts.model }, adapter, runId, commit: false, candidates: Number(cand[1] || 3) })
            : await runCodingAgent({ repo: ws, task: opts.task.prompt, models: { main: opts.model, reviewer: opts.model }, adapter, runId, commit: false, ...(this.variant === "adaptive" ? { strategy: "adaptive" as const } : {}) });
          exit = out.outcome;
          finalText = out.case.implementation?.summary ?? out.reason ?? "";
        }
      } else {
        throw new NotBuiltError(`${opts.condition} is not supported by the embedded agent yet`);
      }
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      exit = "error";
    }
    // A recipe that caught the provider's refusal reports it as its failure reason; surface it so the runner does not record the trial.
    if (!error && exit !== "success" && PROVIDER_REFUSAL.test(finalText)) error = finalText;
    const journals = findJournals(opts.workspace);
    const m = metricsOf(journals, { real_usage: true });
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

/** Gate outcomes from a durable journal: every `verify.result` event (pass and block). */
export function gateEventsOf(journal: string): GateEvent[] {
  let text = "";
  try {
    text = readFileSync(journal, "utf8");
  } catch {
    return [];
  }
  const out: GateEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("verify.result")) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; data?: Record<string, unknown> };
      if (ev.type !== "verify.result") continue;
      const d = ev.data ?? {};
      const detail = d["problems"] ?? d["exit_codes"] ?? d["tampered"];
      out.push({ phase: String(d["phase"] ?? ""), gate: String(d["gate"] ?? d["phase"] ?? "verify"), blocked: d["pass"] === false, ...(detail !== undefined ? { detail: JSON.stringify(detail).slice(0, 300) } : {}) });
    } catch {
      /* not JSON */
    }
  }
  return out;
}
