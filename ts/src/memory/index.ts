/**
 * HarnessKit memory (doc 16 §3.6): project notes, procedural playbooks and an
 * episodic index, behind a write gate, with journaled reads and frozen/off modes.
 */
import { loadNotes, readNote, renderIndex, searchNotes } from "./notes.ts";
import { memoryPaths, type MemoryPaths } from "./paths.ts";
import { proposeNote } from "./proposals.ts";
import type { GateOptions, MemoryMode, MemoryOptions, Note, NoteDraft, NoteHit, ProposalResult, Provenance } from "./types.ts";

export type * from "./types.ts";
export { Bm25Index, tokenize } from "./bm25.ts";
export { DEFAULT_ALLOWED_HOSTS, DEFAULT_LIMITS, gateBullet, gateNote, injectionFindings } from "./gate.ts";

export type ProjectMemory = {
  /** At most 200 lines: `- [id] Title — hook`, `(stale)` appended when an anchor changed. */
  index(): Promise<string>;
  read(id: string): Promise<Note | undefined>;
  search(q: string, k?: number): Promise<NoteHit[]>;
  propose(note: NoteDraft, provenance: Provenance): ProposalResult;
};

export type Memory = {
  readonly mode: MemoryMode;
  readonly harness: string;
  readonly root: string;
  readonly project: ProjectMemory;
};

export class MemoryFrozenError extends Error {
  constructor(op: string, snapshot: string) {
    super(`memory is frozen (snapshot ${snapshot}): ${op} rejected; open memory in "live" mode to write`);
    this.name = "MemoryFrozenError";
  }
}

/** Raw (unjournaled) reads over either the live files or a frozen snapshot. */
type Source = {
  notes(): Note[];
  note(id: string): Note | undefined;
};

function liveSource(paths: MemoryPaths): Source {
  return {
    notes: () => loadNotes(paths.root, paths.notes),
    note: (id) => readNote(paths.root, paths.notes, id),
  };
}

const DEFAULT_K = 5;

export function openMemory(opts: MemoryOptions): Memory {
  const { root, harness, mode, ctx } = opts;
  const paths = memoryPaths(root);
  const clock = opts.clock ?? (() => new Date().toISOString());
  const gate: GateOptions = { redactor: opts.redactor, allowedHosts: opts.allowedHosts, limits: opts.limits };
  const src = liveSource(paths);

  /** Journal a read when a durable context is attached; replay returns the recorded result. */
  const journaled = async <T>(op: string, input: Record<string, unknown>, fn: () => T): Promise<T> => {
    if (!ctx) return fn();
    const out = await ctx.activity(`memory.${op}`, { harness, mode, ...input }, async () => (fn() ?? null) as T, { effect: "pure" });
    return (out ?? undefined) as T;
  };

  const off = mode === "off";

  const project: ProjectMemory = {
    index: () => journaled("index", {}, () => (off ? "" : renderIndex(src.notes()))),
    read: (id) => journaled("read", { id }, () => (off ? undefined : src.note(id))),
    search: (q, k = DEFAULT_K) => journaled("search", { q, k }, () => (off ? [] : searchNotes(src.notes(), q, k))),
    propose: (note, provenance) => {
      if (off) return { status: "skipped", reasons: ["memory.off"] };
      return proposeNote(paths, note, provenance, gate, clock());
    },
  };

  return { mode, harness, root, project };
}
