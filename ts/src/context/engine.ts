import { createRedactor, type Redactor } from "../runtime/redact.ts";
import { defaultProcessors, SECTION_SEPARATOR } from "./processors.ts";
import type { CompiledContext, ContextInput, ContextState, Processor, ProcessorEnv } from "./types.ts";

/**
 * `ContextEngine` (design doc 16 §3.5): compiles each model call's system
 * prompt and messages through a processor pipeline.
 *
 * The first two system sections, `pinned` and the skill index, form a prefix
 * that is byte-identical on every call, so providers can cache it. Everything
 * that varies (phase skill, case summary, memory, history) comes after it.
 *
 * The engine is pure and deterministic apart from the injected `summarize`,
 * which the caller journals. Blob writes (offload, clear) are content-addressed
 * and so idempotent.
 */

export type ContextEngineOptions = {
  processors?: Processor[];
  budgetTokens: number;
  /** Default: characters / 4, rounded up. */
  countTokens?: (text: string) => number;
  /** Tool results of turns older than this many assistant turns are stubbed. Default 6. */
  clearAfterTurns?: number;
  /** Stub old tool results in batches of this many turns. Default 1 (rolling). */
  clearBatch?: number;
  /** Tool results longer than this many characters are offloaded (when `blobs` is given). Default 8000. */
  offloadChars?: number;
  /** Compaction never summarises the last this-many turns. Default 4. */
  keepRecentTurns?: number;
  /** Redaction for anything written to blobs. Default: `createRedactor()`. */
  redact?: Redactor;
};

export const charsOver4 = (s: string): number => Math.ceil(s.length / 4);

export class ContextEngine {
  private readonly processors: Processor[];
  private readonly env: ProcessorEnv;

  constructor(opts: ContextEngineOptions) {
    this.processors = opts.processors ?? defaultProcessors();
    this.env = {
      budgetTokens: opts.budgetTokens,
      countTokens: opts.countTokens ?? charsOver4,
      clearAfterTurns: opts.clearAfterTurns ?? 6,
      clearBatch: opts.clearBatch ?? 1,
      offloadChars: opts.offloadChars ?? 8000,
      keepRecentTurns: opts.keepRecentTurns ?? 4,
      redact: opts.redact ?? createRedactor(),
      summaryCache: new Map(),
    };
  }

  /** The cache-stable prefix for this input: `pinned`, then the skill index. */
  prefix(input: Pick<ContextInput, "pinned" | "skillIndex">): string {
    return input.skillIndex ? `${input.pinned}${SECTION_SEPARATOR}${input.skillIndex}` : input.pinned;
  }

  async compile(input: ContextInput): Promise<CompiledContext> {
    let state: ContextState = { input, system: [], messages: [...input.history], accounting: [], notes: [] };
    for (const p of this.processors) state = await p.run(state, this.env);

    const parts = state.system.filter((p) => p.text.length > 0);
    let prefixLength = 0;
    for (let i = 0; i < parts.length && (parts[i]!.tier === "pinned" || parts[i]!.tier === "skill_index"); i++) {
      prefixLength += (i > 0 ? SECTION_SEPARATOR.length : 0) + parts[i]!.text.length;
    }
    const total = state.accounting.find((a) => a.tier === "total")?.tokens;
    return {
      system: parts.map((p) => p.text).join(SECTION_SEPARATOR),
      systemParts: parts,
      prefixLength,
      messages: state.messages,
      accounting: state.accounting,
      overBudget: total !== undefined && total > this.env.budgetTokens,
      notes: state.notes,
      ...(state.compacted ? { compacted: state.compacted } : {}),
    };
  }
}
