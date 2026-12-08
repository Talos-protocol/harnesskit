import type { Message } from "../core/types.ts";
import type { Redactor } from "../runtime/redact.ts";
import type { BlobStore } from "../storage/index.ts";

export type MemoryItem = {
  id: string;
  text: string;
  /** The note's anchors changed since it was written (doc 16 §3.6). */
  stale?: boolean;
  untrusted?: boolean;
};

export type ContextInput = {
  /** Harness rules and anything else that never changes during a run. Start of the cache-stable prefix. */
  pinned: string;
  /** The skill index (`name: description` lines). End of the cache-stable prefix. */
  skillIndex: string;
  /** Body of the skill driving the current phase. */
  phaseSkill?: string;
  /** The case so far (what is known, decided, open). Never compacted away. */
  caseSummary?: string;
  memory?: MemoryItem[];
  history: Message[];
  /** Where offloaded and cleared tool-result bodies go, so they stay readable by handle. */
  blobs?: BlobStore;
  /** Summarises the oldest turns when over budget. The caller journals it (e.g. as a durable activity). */
  summarize?: (msgs: Message[]) => Promise<string>;
};

export type Tier = "pinned" | "skill_index" | "phase" | "case" | "memory" | "history" | "total";
export type TierAccounting = { tier: Tier; tokens: number };
export type SystemPart = { tier: Exclude<Tier, "history" | "total">; text: string };

export type ContextState = {
  input: ContextInput;
  system: SystemPart[];
  messages: Message[];
  accounting: TierAccounting[];
  /** Deterministic one-line records of what each processor did. */
  notes: string[];
  compacted?: { messages: number; summary: string };
};

export type ProcessorEnv = {
  budgetTokens: number;
  countTokens: (text: string) => number;
  clearAfterTurns: number;
  /** Stub in batches of this many turns (default 1: a rolling window). */
  clearBatch?: number;
  offloadChars: number;
  keepRecentTurns: number;
  redact: Redactor;
  /** Summaries by hash of the summarised messages, so recompiling the same history does not summarise twice. */
  summaryCache: Map<string, string>;
};

export type Processor = {
  name: string;
  run(state: ContextState, env: ProcessorEnv): ContextState | Promise<ContextState>;
};

export type CompiledContext = {
  system: string;
  systemParts: SystemPart[];
  /** `system.slice(0, prefixLength)` is the cache-stable prefix (pinned + skill index). */
  prefixLength: number;
  messages: Message[];
  accounting: TierAccounting[];
  overBudget: boolean;
  notes: string[];
  /** Set when compaction ran. Persist `messages` as the new history so the summary is not recomputed. */
  compacted?: { messages: number; summary: string };
};
