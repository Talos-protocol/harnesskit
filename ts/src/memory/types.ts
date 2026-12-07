import type { DurableContext } from "../durable/context.ts";
import type { Redactor } from "../runtime/redact.ts";

export type MemoryMode = "live" | "frozen" | "off";

export type ProvenanceSource = "agent" | "human" | "consolidation";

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

/** A repo file a note is about; the note is stale once the file's hash changes. */
export type Anchor = { path: string; sha256: string };

export type NoteDraft = {
  title: string;
  body: string;
  tags?: string[];
  /** Paths (hashed at proposal time) or explicit `{ path, sha256 }` anchors. */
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

export type ProposalStatus = "proposed" | "quarantined" | "rejected" | "skipped";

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
  /** Proposal files merged into an identical earlier proposal. */
  deduped: number;
  promoted: Array<{ proposal: string; note: string; reason: "independent_runs" | "human" }>;
  /** Proposal ids dropped because they outlived the TTL. */
  expired: string[];
  stale: Array<{ id: string; anchors: string[] }>;
  pending: number;
  quarantined: number;
};

export type GateLimits = {
  titleChars: number;
  bodyChars: number;
  hookChars: number;
  tags: number;
  tagChars: number;
  bulletChars: number;
  evidence: number;
  evidenceChars: number;
  anchors: number;
};

export type GateOptions = {
  redactor?: Redactor;
  /** Hosts URLs may point at (subdomains included). Replaces the default list. */
  allowedHosts?: string[];
  limits?: Partial<GateLimits>;
};

export type GateVerdict = { status: "accept" | "quarantine" | "reject"; reasons: string[] };

export type EpisodicBackend = "auto" | "fts5" | "bm25";

export type MemoryOptions = GateOptions & {
  /** Repository root. Memory lives in `<root>/.harnesskit/memory` and `<root>/.harness/`. */
  root: string;
  harness: string;
  mode: MemoryMode;
  ctx?: DurableContext;
  /** Wall clock for timestamps and TTLs. Default: `new Date().toISOString()`. */
  clock?: () => string;
  /** Proposals older than this are dropped by `consolidate()`. Default 30. */
  ttlDays?: number;
  /** Episodic index backend. `auto` uses FTS5 when the bundled SQLite has it. */
  episodic?: EpisodicBackend;
  /** Frozen mode: fail to open unless the snapshot hash equals this. */
  expectSnapshot?: string;
};
