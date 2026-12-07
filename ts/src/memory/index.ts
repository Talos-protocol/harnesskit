/**
 * HarnessKit memory (doc 16 §3.6): project notes, procedural playbooks and an
 * episodic index, behind a write gate, with journaled reads and frozen/off modes.
 */
import { consolidate } from "./consolidate.ts";
import { Bm25EpisodeStore, episodeId, type EpisodeStore, FtsEpisodeStore, fts5Available, normalizeEpisode } from "./episodic.ts";
import { gateBullet, redactorOf } from "./gate.ts";
import { loadNotes, readNote, renderIndex, searchNotes } from "./notes.ts";
import { memoryPaths, type MemoryPaths } from "./paths.ts";
import { applyDelta, fold, type FoldedBullet, playbookPath, rank, readDeltas } from "./playbook.ts";
import { proposeNote, quarantineBullet } from "./proposals.ts";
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
export { Bm25Index, tokenize } from "./bm25.ts";
export { fts5Available } from "./episodic.ts";
export { DEFAULT_ALLOWED_HOSTS, DEFAULT_LIMITS, gateBullet, gateNote, injectionFindings } from "./gate.ts";

export type ProjectMemory = {
  /** At most 200 lines: `- [id] Title — hook`, `(stale)` appended when an anchor changed. */
  index(): Promise<string>;
  read(id: string): Promise<Note | undefined>;
  search(q: string, k?: number): Promise<NoteHit[]>;
  propose(note: NoteDraft, provenance: Provenance): ProposalResult;
};

export type ProceduralMemory = {
  /** This harness's bullets for `phase` (and phase `*`), best first. */
  top(phase: string, k?: number): Promise<Bullet[]>;
  /** Gate a delta and append it to the playbook log. Untrusted deltas are quarantined, not applied. */
  propose(delta: BulletDelta, provenance: Provenance): ProposalResult;
};

export type EpisodicMemory = {
  readonly backend: "fts5" | "bm25";
  /** Store a past run. Secrets are redacted; identical episodes are stored once. */
  record(episode: Episode): { status: "recorded" | "duplicate" | "rejected" | "skipped"; id?: string; reasons: string[] };
  search(q: string, k?: number): Promise<Episode[]>;
};

export type Memory = {
  readonly mode: MemoryMode;
  readonly harness: string;
  readonly root: string;
  readonly project: ProjectMemory;
  readonly procedural: ProceduralMemory;
  readonly episodic: EpisodicMemory;
  /** Offline: dedupe, promote (≥ 2 independent runs or a human), expire by TTL, report stale notes. */
  consolidate(): ConsolidationReport;
  /** Close the episodic database, if one was opened. */
  close(): void;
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
  bullets(): Map<string, FoldedBullet>;
};

function liveSource(paths: MemoryPaths, harness: string): Source {
  return {
    notes: () => loadNotes(paths.root, paths.notes),
    note: (id) => readNote(paths.root, paths.notes, id),
    bullets: () => fold(readDeltas(playbookPath(paths.playbooks, harness))),
  };
}

const DEFAULT_K = 5;
const DEFAULT_TTL_DAYS = 30;

export function openMemory(opts: MemoryOptions): Memory {
  const { root, harness, mode, ctx } = opts;
  const paths = memoryPaths(root);
  const clock = opts.clock ?? (() => new Date().toISOString());
  const gate: GateOptions = { redactor: opts.redactor, allowedHosts: opts.allowedHosts, limits: opts.limits };
  const src = liveSource(paths, harness);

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

  const procedural: ProceduralMemory = {
    top: (phase, k = DEFAULT_K) => journaled("top", { phase, k }, () => (off ? [] : rank(src.bullets().values(), phase, k))),
    propose: (delta, provenance) => {
      if (off) return { status: "skipped", reasons: ["memory.off"] };
      const v = gateBullet(delta, provenance, gate);
      if (v.status === "reject") return { status: "rejected", reasons: v.reasons };
      const now = clock();
      if (v.status === "quarantine") return quarantineBullet(paths, harness, delta, provenance, v, now);
      const r = applyDelta(playbookPath(paths.playbooks, harness), delta, provenance, now);
      if (!r.applied && !r.reasons.includes("duplicate")) return { status: "rejected", reasons: r.reasons };
      return { status: "proposed", id: r.id, reasons: r.reasons };
    },
  };

  const backend: "fts5" | "bm25" =
    opts.episodic === "fts5" || opts.episodic === "bm25" ? opts.episodic : fts5Available() ? "fts5" : "bm25";
  let store: EpisodeStore | undefined;
  const episodes = (): EpisodeStore =>
    (store ??= backend === "fts5" ? new FtsEpisodeStore(paths.db) : new Bm25EpisodeStore(paths.episodesFallback));

  const episodic: EpisodicMemory = {
    backend,
    record: (episode) => {
      if (off) return { status: "skipped", reasons: ["memory.off"] };
      const { episode: e, problems } = normalizeEpisode(episode, redactorOf(gate));
      if (!e) return { status: "rejected", reasons: problems };
      const id = episodeId(e);
      return { status: episodes().add(e) ? "recorded" : "duplicate", id, reasons: [] };
    },
    search: (q, k = DEFAULT_K) => journaled("episodes.search", { q, k }, () => (off ? [] : episodes().search(q, k))),
  };

  const consolidateNow = (): ConsolidationReport => {
    if (off) return { deduped: 0, promoted: [], expired: [], stale: [], pending: 0, quarantined: 0 };
    return consolidate(paths, clock(), opts.ttlDays ?? DEFAULT_TTL_DAYS);
  };

  return { mode, harness, root, project, procedural, episodic, consolidate: consolidateNow, close: () => store?.close() };
}
