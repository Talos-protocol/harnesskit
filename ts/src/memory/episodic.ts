/**
 * Episodic index: past runs as `{ symptom, cause, fix }` records (doc 16 §3.6).
 *
 * Primary backend: built-in `node:sqlite` with FTS5 at `.harness/memory.db`.
 * Fallback when the bundled SQLite lacks FTS5: an in-process BM25 index persisted
 * as JSON at `.harness/memory-episodes.json`. Both rank by relevance, then the
 * more recent `ts`, then id, so results are deterministic.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalize } from "../core/jcs.ts";
import { Bm25Index, type Bm25Json, tokenize } from "./bm25.ts";
import { sha256, writeAtomic } from "./paths.ts";
import type { Episode } from "./types.ts";

type Sqlite = typeof import("node:sqlite");
type Db = InstanceType<Sqlite["DatabaseSync"]>;

/** Loaded lazily so memory without episodes never touches the experimental module. */
function sqlite(): Sqlite | undefined {
  try {
    return process.getBuiltinModule("node:sqlite") as Sqlite | undefined;
  } catch {
    return undefined;
  }
}

let ftsProbe: boolean | undefined;

export function fts5Available(): boolean {
  if (ftsProbe !== undefined) return ftsProbe;
  const mod = sqlite();
  if (!mod) return (ftsProbe = false);
  try {
    const db = new mod.DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE probe USING fts5(x)");
      ftsProbe = true;
    } finally {
      db.close();
    }
  } catch {
    ftsProbe = false;
  }
  return ftsProbe;
}

export function episodeId(e: Episode): string {
  return `e-${sha256(canonicalize(e)).slice(0, 16)}`;
}

export function episodeText(e: Episode): string {
  return `${e.symptom}\n${e.cause}\n${e.fix}\n${e.links.join(" ")}`;
}

const EPISODE_FIELD_CHARS = 2000;
const EPISODE_LINKS = 20;

/**
 * Validate an episode and make it safe to store: every string field redacted and
 * capped. Episodes are recall data, not instructions, so secrets are redacted
 * rather than rejected and long fields are truncated.
 */
export function normalizeEpisode(e: Episode, redact: (s: string) => string): { episode?: Episode; problems: string[] } {
  const problems: string[] = [];
  for (const f of ["run_id", "harness", "symptom", "ts"] as const) {
    if (typeof e?.[f] !== "string" || e[f].trim() === "") problems.push(`episode.${f}`);
  }
  if (problems.length > 0) return { problems };
  const s = (v: unknown) => {
    const t = redact(typeof v === "string" ? v : "");
    return t.length > EPISODE_FIELD_CHARS ? `${t.slice(0, EPISODE_FIELD_CHARS - 1)}…` : t;
  };
  return {
    problems,
    episode: {
      run_id: e.run_id,
      harness: e.harness,
      symptom: s(e.symptom),
      cause: s(e.cause),
      fix: s(e.fix),
      links: (Array.isArray(e.links) ? e.links : []).slice(0, EPISODE_LINKS).map(s),
      ts: e.ts,
    },
  };
}

export interface EpisodeStore {
  readonly backend: "fts5" | "bm25";
  /** False when the identical episode is already stored. */
  add(e: Episode): boolean;
  search(q: string, k: number): Episode[];
  all(): Episode[];
  close(): void;
}

const byTsThenId = (a: { ts: string; id: string }, b: { ts: string; id: string }) =>
  a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** FTS5 MATCH expression built from our own tokens: bare words, quoted, OR-ed. Never raw user syntax. */
function matchExpr(q: string): string | undefined {
  const terms = [...new Set(tokenize(q))].sort();
  return terms.length === 0 ? undefined : terms.map((t) => `"${t}"`).join(" OR ");
}

export class FtsEpisodeStore implements EpisodeStore {
  readonly backend = "fts5" as const;
  private readonly db: Db;

  constructor(path: string) {
    const mod = sqlite();
    if (!mod || !fts5Available()) throw new Error("FTS5 is not available in this Node's bundled SQLite");
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new mod.DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS episodes (
        rowid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        ts TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(symptom, cause, fix, links);
    `);
  }

  add(e: Episode): boolean {
    const id = episodeId(e);
    const r = this.db.prepare("INSERT OR IGNORE INTO episodes (id, ts, json) VALUES (?, ?, ?)").run(id, e.ts, JSON.stringify(e));
    if (Number(r.changes) === 0) return false;
    this.db
      .prepare("INSERT INTO episodes_fts (rowid, symptom, cause, fix, links) VALUES (?, ?, ?, ?, ?)")
      .run(r.lastInsertRowid, e.symptom, e.cause, e.fix, e.links.join(" "));
    return true;
  }

  search(q: string, k: number): Episode[] {
    const expr = matchExpr(q);
    if (!expr || k <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT e.json AS json FROM episodes_fts f JOIN episodes e ON e.rowid = f.rowid
         WHERE episodes_fts MATCH ? ORDER BY bm25(episodes_fts) ASC, e.ts DESC, e.id ASC LIMIT ?`,
      )
      .all(expr, k) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as Episode);
  }

  all(): Episode[] {
    const rows = this.db.prepare("SELECT json FROM episodes ORDER BY ts DESC, id ASC").all() as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as Episode);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

type Bm25File = { v: 1; episodes: Record<string, Episode>; index: Bm25Json };

export class Bm25EpisodeStore implements EpisodeStore {
  readonly backend = "bm25" as const;
  private readonly path: string | undefined;
  private readonly episodes = new Map<string, Episode>();
  private index = new Bm25Index();

  /** `path` undefined keeps the index in memory only (frozen snapshots). */
  constructor(path: string | undefined) {
    this.path = path;
    if (path && existsSync(path)) {
      const data = JSON.parse(readFileSync(path, "utf8")) as Bm25File;
      for (const [id, e] of Object.entries(data.episodes)) this.episodes.set(id, e);
      this.index = Bm25Index.fromJSON(data.index);
    }
  }

  add(e: Episode): boolean {
    const id = episodeId(e);
    if (this.episodes.has(id)) return false;
    this.episodes.set(id, e);
    this.index.add(id, episodeText(e));
    if (this.path) {
      const episodes = Object.fromEntries([...this.episodes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
      writeAtomic(this.path, JSON.stringify({ v: 1, episodes, index: this.index.toJSON() } satisfies Bm25File));
    }
    return true;
  }

  search(q: string, k: number): Episode[] {
    if (k <= 0) return [];
    return this.index
      .search(q, this.episodes.size)
      .map((h) => ({ ...h, ts: this.episodes.get(h.id)!.ts }))
      .sort((a, b) => b.score - a.score || byTsThenId(a, b))
      .slice(0, k)
      .map((h) => this.episodes.get(h.id)!);
  }

  all(): Episode[] {
    return [...this.episodes.entries()].map(([id, e]) => ({ id, ts: e.ts, e })).sort(byTsThenId).map((x) => x.e);
  }

  close(): void {}
}
