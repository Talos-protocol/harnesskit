/**
 * Snapshots for frozen mode (doc 13 §4): everything memory serves, captured at
 * open and identified by a content hash, so a benchmark can pin "this memory"
 * and a replayed or re-run case sees exactly the same reads.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "../core/jcs.ts";
import { Bm25EpisodeStore, episodeId, type EpisodeStore, FtsEpisodeStore } from "./episodic.ts";
import { loadNotes } from "./notes.ts";
import { type MemoryPaths, sha256 } from "./paths.ts";
import { fold, type FoldedBullet, playbookPath, readDeltas } from "./playbook.ts";
import type { Episode, Note } from "./types.ts";

export type Snapshot = {
  id: string;
  notes: Note[];
  bullets: Map<string, FoldedBullet>;
  episodes: Episode[];
};

/** Read every stored episode without creating a database that does not exist yet. */
export function storedEpisodes(paths: MemoryPaths, backend: "fts5" | "bm25", open?: EpisodeStore): Episode[] {
  if (open) return open.all();
  if (backend === "fts5") {
    if (!existsSync(paths.db)) return [];
    const s = new FtsEpisodeStore(paths.db);
    try {
      return s.all();
    } finally {
      s.close();
    }
  }
  return existsSync(paths.episodesFallback) ? new Bm25EpisodeStore(paths.episodesFallback).all() : [];
}

function servedFiles(dir: string, ext: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)).sort() : [];
}

/**
 * `sha256:<hex>` over the served memory: note and playbook files (bytes), which
 * notes are stale right now, and the episodes. Proposals are not served, so they
 * do not count.
 */
export function snapshotHash(paths: MemoryPaths, notes: Note[], episodes: Episode[]): string {
  const parts: unknown[] = [];
  for (const f of servedFiles(paths.notes, ".md")) parts.push(["notes", f, sha256(readFileSync(join(paths.notes, f)))]);
  for (const f of servedFiles(paths.playbooks, ".jsonl")) parts.push(["playbooks", f, sha256(readFileSync(join(paths.playbooks, f)))]);
  parts.push(["stale", notes.filter((n) => n.stale).map((n) => [n.id, n.stale_anchors])]);
  parts.push(["episodes", episodes.map(episodeId).sort()]);
  return `sha256:${sha256(canonicalize(parts))}`;
}

export function takeSnapshot(paths: MemoryPaths, harness: string, backend: "fts5" | "bm25"): Snapshot {
  const notes = loadNotes(paths.root, paths.notes);
  const episodes = storedEpisodes(paths, backend);
  return {
    id: snapshotHash(paths, notes, episodes),
    notes,
    bullets: fold(readDeltas(playbookPath(paths.playbooks, harness))),
    episodes,
  };
}

/** An in-memory episode index over the snapshot, same backend as live so ranking matches. */
export function snapshotEpisodeStore(s: Snapshot, backend: "fts5" | "bm25"): EpisodeStore {
  const store = backend === "fts5" ? new FtsEpisodeStore(":memory:") : new Bm25EpisodeStore(undefined);
  for (const e of s.episodes) store.add(e);
  return store;
}
