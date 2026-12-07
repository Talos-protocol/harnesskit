import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelAdapter } from "../../../core/types.ts";
import { DurableContext } from "../../../durable/context.ts";
import { FileJournalStore } from "../../../durable/journal.ts";
import { HARNESS_VERSION as CODING_VERSION, runCodingAgent } from "../../../harnesses/coding/index.ts";
import { runLoop } from "../../../runtime/loop.ts";
import { LocalSandbox } from "../../../sandbox/sandbox.ts";
import { codeTools, shellTool } from "../../../tools/code.ts";
import { findJournals, metricsOf } from "../../trajectory.ts";
import { repoRel } from "../../paths.ts";
import { NotBuiltError, type AgentRunner, type ConditionId, type GateEvent } from "../types.ts";

/**
 * Agent kind (a): our embedded loop.
 *
 *   bare       runLoop with the SAME tools the recipe gives the model (code_view /
 *              code_edit / code_create / shell_run) and one plain instruction, no
 *              phases, gates or guards. Ends when the model stops calling tools.
 *   harnessed  the HarnessKit recipe (today the Coding Agent, imported through its
 *              existing export path while the kernel/recipes refactor lands).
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

export async function resolveAdapter(model: string): Promise<ModelAdapter> {
  const provider = model.split(":")[0];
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
  private readonly recipe: string;
  private readonly maxSteps: number;
  private readonly adapterFor: (model: string) => Promise<ModelAdapter>;

  constructor(opts: EmbeddedOptions) {
    this.id = opts.id;
    this.recipe = opts.recipe;
    this.maxSteps = opts.maxSteps ?? 60;
    this.adapterFor = opts.adapterFor ?? resolveAdapter;
  }

  async check(condition: ConditionId, model: string): Promise<void> {
    if (this.recipe !== "coding") throw new NotBuiltError(`embedded recipe "${this.recipe}" has no lift driver yet (supported: coding)`);
    if (condition.startsWith("ablation:")) throw new NotBuiltError(`${condition}: the ${this.recipe} recipe (v${CODING_VERSION}) exposes no per-component switches yet; ablations need the kernel/recipes API`);
    await this.adapterFor(model);
  }

  async version(): Promise<string | null> {
    return `harnesskit-ts/${this.recipe}@${CODING_VERSION}`;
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
          tools: [...codeTools(sb, { viewLog: null }), shellTool(sb)],
          budgets: { max_steps: this.maxSteps },
          max_output_tokens: 16_000,
          phase: "bare",
        });
        finalText = res.final_text;
        exit = res.outcome;
      } else if (opts.condition === "harnessed") {
        const out = await runCodingAgent({ repo: opts.workspace, task: opts.task.prompt, models: { main: opts.model, reviewer: opts.model }, adapter, runId, commit: false });
        exit = out.outcome;
        finalText = out.case.implementation?.summary ?? out.reason ?? "";
      } else {
        throw new NotBuiltError(`${opts.condition} is not supported by the embedded agent yet`);
      }
    } catch (e) {
      error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      exit = "error";
    }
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
