import type { DurableContext } from "../durable/context.ts";

export type MemoryMode = "live" | "frozen" | "off";

export type ProvenanceSource = "agent" | "human" | "consolidation" | "import";

/** Where a memory item came from. Required on every write (doc 16 §3.6). */
export type Provenance = {
  run_id: string;
  source: ProvenanceSource;
  /** Journal refs, file paths, issue URLs: whatever lets a reviewer check the claim. */
  evidence: string[];
  ts: string;
  /** Set when the content was derived from attacker-controllable text (issue bodies, web pages). */
  untrusted?: boolean;
};

/** A repository file a note is about; the note is stale once the file's hash changes. */
export type Anchor = { path: string; sha256: string };

export type NoteDraft = {
  title: string;
  body: string;
  tags?: string[];
  /** Repository paths (hashed by the engine at write time) or explicit `{ path, sha256 }` anchors. */
  anchors?: Array<string | Anchor>;
  /** One-line summary for `index()`. Defaults to the first body line. */
  hook?: string;
};

export type Note = {
  id: string;
  title: string;
  hook: string;
  tags: string[];
  provenance: Provenance[];
  anchors: Anchor[];
  created: string;
  updated: string;
  body: string;
  stale: boolean;
  /** Anchor paths whose content changed or vanished. */
  stale_anchors: string[];
};

export type NoteHit = { id: string; title: string; hook: string; tags: string[]; score: number; stale: boolean };

/**
 * `proposed`: stored, waiting for a second independent run or a person. `accepted`: stored and
 * served now (a person wrote it). `merged`: the same content was already stored; this write's
 * provenance was added (and a proposal confirmed by another run became a note). `quarantined`: held
 * by the write gate for review. `rejected`: not stored. `skipped`: memory is off.
 */
export type ProposalStatus = "proposed" | "accepted" | "merged" | "quarantined" | "rejected" | "skipped";

export type ProposalResult = { status: ProposalStatus; id?: string; reasons: string[] };

/** A procedural playbook bullet (ACE-style). */
export type Bullet = { id: string; phase: string; text: string; helpful: number; harmful: number; created_from: string };

export type BulletDelta =
  | { op: "add"; phase: string; text: string; id?: string }
  | { op: "update"; id: string; text: string }
  | { op: "tag_helpful"; id: string }
  | { op: "tag_harmful"; id: string }
  | { op: "remove"; id: string };

export type Episode = {
  run_id: string;
  harness: string;
  symptom: string;
  cause: string;
  fix: string;
  links: string[];
  ts: string;
};

export type ConsolidationReport = {
  /** Kept for compatibility: duplicates merge at write time now, so this is always 0. */
  deduped: number;
  promoted: Array<{ proposal: string; note: string; reason: "independent_runs" | "human" }>;
  /** Items whose expiry passed, and proposals never confirmed within 30 days. */
  expired: string[];
  stale: Array<{ id: string; anchors: string[] }>;
  /** Procedures retired because they hurt more often than they helped. */
  harmful: string[];
  /** Items whose anchored code moved unchanged and were re-anchored. */
  reanchored: string[];
  pending: number;
  quarantined: number;
};

export type MemoryOptions = {
  /** Repository root. Memory lives in `<root>/.harness/memory/` (the engine's store). */
  root: string;
  harness: string;
  mode: MemoryMode;
  ctx?: DurableContext;
  /** Wall clock for timestamps. Default: `new Date().toISOString()`. */
  clock?: () => string;
  /** Frozen mode: fail to open unless the snapshot id equals this. */
  expectSnapshot?: string;
  /** Persist under `.harness/` (default true; false keeps memory in the engine process only). */
  persist?: boolean;
};
