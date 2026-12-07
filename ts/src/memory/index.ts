/**
 * HarnessKit memory (doc 16 §3.6): project notes, procedural playbooks and an
 * episodic index, behind a write gate, with journaled reads and frozen/off modes.
 *
 * Reads return promises: with a `DurableContext` each one is a `pure` activity
 * named `memory.<op>`, so a replayed run gets the recorded result even if the
 * files changed. Writes are synchronous and idempotent (content-addressed), so
 * re-executing them on replay is harmless.
 */
import { consolidate } from "./consolidate.ts";
import { Bm25EpisodeStore, episodeId, type EpisodeStore, FtsEpisodeStore, fts5Available, normalizeEpisode } from "./episodic.ts";
import { gateBullet, redactorOf } from "./gate.ts";
import { loadNotes, readNote, renderIndex, searchNotes } from "./notes.ts";
import { memoryPaths, type MemoryPaths } from "./paths.ts";
import { applyDelta, fold, type FoldedBullet, playbookPath, rank, readDeltas } from "./playbook.ts";
import { proposeNote, quarantineBullet } from "./proposals.ts";
import { memoryReview, type MemoryReview } from "./review.ts";
import { snapshotEpisodeStore, snapshotHash, storedEpisodes, takeSnapshot } from "./snapshot.ts";
import { memoryTools, type MemoryToolOptions, type RawMemory } from "./tools.ts";
import type { Tool } from "../runtime/tool.ts";
import type {
  Bullet,
  BulletDelta,
  ConsolidationReport,
  Episode,
  GateOptions,
  MemoryMode,
  MemoryOptions,
  Note,
  NoteDraft,
  NoteHit,
  ProposalResult,
  Provenance,
} from "./types.ts";

export type * from "./types.ts";
export type { MemoryToolOptions } from "./tools.ts";
export type { ApproveOptions, MemoryReview, ReviewApproval, ReviewItem, ReviewRejection } from "./review.ts";
export { Bm25Index, tokenize } from "./bm25.ts";
export { fts5Available } from "./episodic.ts";
export { DEFAULT_ALLOWED_HOSTS, DEFAULT_LIMITS, gateBullet, gateNote, injectionFindings } from "./gate.ts";

export type ProjectMemory = {
  /** At most 200 lines: `- [id] Title — hook`, `(stale)` appended when an anchor changed. */
  index(): Promise<string>;
  read(id: string): Promise<Note | undefined>;
  search(q: string, k?: number): Promise<NoteHit[]>;
  /** Gate a note and file it as a proposal. Agents never write notes directly. */
  propose(note: NoteDraft, provenance: Provenance): ProposalResult;
};

export type ProceduralMemory = {
  /** This harness's bullets for `phase` (and phase `*`), best first. */
  top(phase: string, k?: number): Promise<Bullet[]>;
  /** Gate a delta and append it to the playbook log. Untrusted deltas are quarantined, not applied. */
  propose(delta: BulletDelta, provenance: Provenance): ProposalResult;
};

export type EpisodeRecordResult = { status: "recorded" | "duplicate" | "rejected" | "skipped"; id?: string; reasons: string[] };

export type EpisodicMemory = {
  readonly backend: "fts5" | "bm25";
  /** Store a past run. Secrets are redacted; identical episodes are stored once. */
  record(episode: Episode): EpisodeRecordResult;
  search(q: string, k?: number): Promise<Episode[]>;
};

export type Memory = {
  readonly mode: MemoryMode;
  readonly harness: string;
  readonly root: string;
  readonly project: ProjectMemory;
  readonly procedural: ProceduralMemory;
  readonly episodic: EpisodicMemory;
  /**
   * `sha256:<hex>` of the served memory. Frozen: the snapshot taken at open.
   * Live: recomputed now (record it in the run manifest to pin a run). Off: `"off"`.
   */
  snapshot(): string;
  /** Offline: dedupe, promote (≥ 2 independent runs or a human), expire by TTL, report stale notes. */
  consolidate(): ConsolidationReport;
  /** Human review of pending and quarantined proposals: list, approve (as `source: "human"`), reject. */
  readonly review: MemoryReview;
  /** `memory_search` and `memory_note`; none when memory is off. */
  tools(opts?: MemoryToolOptions): Tool[];
  /** Close the episodic database, if one was opened. */
  close(): void;
};

export class MemoryFrozenError extends Error {
  readonly snapshot: string;
  constructor(op: string, snapshot: string) {
    super(`memory is frozen (snapshot ${snapshot}): ${op} rejected; open memory in "live" mode to write`);
    this.name = "MemoryFrozenError";
    this.snapshot = snapshot;
  }
}

/** Raw (unjournaled) reads over either the live files or a frozen snapshot. */
type Source = {
  notes(): Note[];
  note(id: string): Note | undefined;
  bullets(): Iterable<FoldedBullet>;
  episodes(): EpisodeStore;
};

const EMPTY_REPORT = (): ConsolidationReport => ({ deduped: 0, promoted: [], expired: [], stale: [], pending: 0, quarantined: 0 });
const DEFAULT_K = 5;
const DEFAULT_TTL_DAYS = 30;

export function openMemory(opts: MemoryOptions): Memory {
  const { root, harness, mode, ctx } = opts;
  if (mode !== "live" && mode !== "frozen" && mode !== "off") throw new Error(`openMemory: unknown mode ${String(mode)}`);
  const paths: MemoryPaths = memoryPaths(root);
  const clock = opts.clock ?? (() => new Date().toISOString());
  const gate: GateOptions = { redactor: opts.redactor, allowedHosts: opts.allowedHosts, limits: opts.limits };
  const backend: "fts5" | "bm25" = opts.episodic === "fts5" || opts.episodic === "bm25" ? opts.episodic : fts5Available() ? "fts5" : "bm25";
  const off = mode === "off";

  let store: EpisodeStore | undefined;
  let src: Source;
  let snapshotId: string | undefined;

  if (mode === "frozen") {
    const snap = takeSnapshot(paths, harness, backend);
    if (opts.expectSnapshot !== undefined && opts.expectSnapshot !== snap.id) {
      throw new Error(`memory snapshot mismatch: expected ${opts.expectSnapshot}, found ${snap.id}`);
    }
    snapshotId = snap.id;
    // Callers get copies, so nothing they do can alter the snapshot.
    src = {
      notes: () => structuredClone(snap.notes),
      note: (id) => structuredClone(snap.notes.find((n) => n.id === id)),
      bullets: () => snap.bullets.values(),
      episodes: () => (store ??= snapshotEpisodeStore(snap, backend)),
    };
  } else {
    src = {
      notes: () => loadNotes(paths.root, paths.notes),
      note: (id) => readNote(paths.root, paths.notes, id),
      bullets: () => fold(readDeltas(playbookPath(paths.playbooks, harness))).values(),
      episodes: () => (store ??= backend === "fts5" ? new FtsEpisodeStore(paths.db) : new Bm25EpisodeStore(paths.episodesFallback)),
    };
  }

  /** Journal a read when a durable context is attached; replay returns the recorded result. */
  const journaled = async <T>(op: string, input: Record<string, unknown>, fn: () => T): Promise<T> => {
    if (!ctx) return fn();
    const out = await ctx.activity(`memory.${op}`, { harness, mode, ...input }, async () => (fn() ?? null) as T, { effect: "pure" });
    return (out ?? undefined) as T;
  };

  /** Every write goes through here: off → skipped, frozen → throws. */
  const write = <T>(op: string, skipped: T, fn: () => T): T => {
    if (off) return skipped;
    if (snapshotId !== undefined) throw new MemoryFrozenError(op, snapshotId);
    return fn();
  };
  const skipped: ProposalResult = { status: "skipped", reasons: ["memory.off"] };

  const raw: RawMemory = {
    searchNotes: (q, k) => (off ? [] : searchNotes(src.notes(), q, k)),
    readNote: (id) => (off ? undefined : src.note(id)),
    searchEpisodes: (q, k) => (off ? [] : src.episodes().search(q, k)),
    proposeNote: (note, provenance) => write("project.propose", skipped, () => proposeNote(paths, note, provenance, gate, clock())),
    now: clock,
  };

  const project: ProjectMemory = {
    index: () => journaled("index", {}, () => (off ? "" : renderIndex(src.notes()))),
    read: (id) => journaled("read", { id }, () => raw.readNote(id)),
    search: (q, k = DEFAULT_K) => journaled("search", { q, k }, () => raw.searchNotes(q, k)),
    propose: raw.proposeNote,
  };

  const procedural: ProceduralMemory = {
    top: (phase, k = DEFAULT_K) => journaled("top", { phase, k }, () => (off ? [] : rank(src.bullets(), phase, k))),
    propose: (delta, provenance) =>
      write("procedural.propose", skipped, () => {
        const v = gateBullet(delta, provenance, gate);
        if (v.status === "reject") return { status: "rejected", reasons: v.reasons };
        const now = clock();
        if (v.status === "quarantine") return quarantineBullet(paths, harness, delta, provenance, v, now);
        const r = applyDelta(playbookPath(paths.playbooks, harness), delta, provenance, now);
        if (!r.applied && !r.reasons.includes("duplicate")) return { status: "rejected", reasons: r.reasons };
        return { status: "proposed", id: r.id, reasons: r.reasons };
      }),
  };

  const episodic: EpisodicMemory = {
    backend,
    record: (episode) =>
      write<EpisodeRecordResult>("episodic.record", { status: "skipped", reasons: ["memory.off"] }, () => {
        const { episode: e, problems } = normalizeEpisode(episode, redactorOf(gate));
        if (!e) return { status: "rejected", reasons: problems };
        return { status: src.episodes().add(e) ? "recorded" : "duplicate", id: episodeId(e), reasons: [] };
      }),
    search: (q, k = DEFAULT_K) => journaled("episodes.search", { q, k }, () => raw.searchEpisodes(q, k)),
  };

  return {
    mode,
    harness,
    root,
    project,
    procedural,
    episodic,
    snapshot: () => {
      if (off) return "off";
      if (snapshotId !== undefined) return snapshotId;
      return snapshotHash(paths, loadNotes(paths.root, paths.notes), storedEpisodes(paths, backend, store));
    },
    consolidate: () => write("consolidate", EMPTY_REPORT(), () => consolidate(paths, clock(), opts.ttlDays ?? DEFAULT_TTL_DAYS)),
    review: memoryReview(
      paths,
      clock,
      (op, fn) => {
        if (off) throw new Error(`memory is off: ${op} rejected; open memory in "live" mode to review`);
        return write(op, undefined as never, fn);
      },
      off,
    ),
    tools: (toolOpts) => (off ? [] : memoryTools(raw, toolOpts)),
    close: () => {
      store?.close();
      store = undefined;
    },
  };
}
