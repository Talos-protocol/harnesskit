/**
 * Shapes of engine results. Field names match the wire (and the rest of HarnessKit's data
 * types): snake_case. Method options are camelCase and converted by the client.
 */

// ---------------------------------------------------------------------------------------------
// Code

export type UnitKind = "module" | "class" | "function" | "method";
export type EdgeKind = "contains" | "imports" | "calls" | "inherits";
export type Direction = "in" | "out" | "both";
export type SliceForm = "name" | "signature" | "skeleton" | "body" | "file";

/** 1-based rank of a hit in each list that contributed to it. */
export type CodeSources = { lexical?: number; path?: number; graph?: number };

export type UnitHit = {
  /** `path::qualname`. */
  id: string;
  path: string;
  kind: UnitKind;
  qualname: string;
  start_line: number;
  end_line: number;
  signature: string;
  doc?: string;
  /** Hash of the unit's source (16 hex digits). */
  hash: string;
  score?: number;
  sources?: CodeSources;
};

export type FileHit = { path: string; score: number; is_test: boolean; sources: CodeSources };

export type LocateResult = {
  engine_version: string;
  index_hash: string;
  mentions: string[];
  files: FileHit[];
  units: UnitHit[];
};

export type ExpandHit = { unit: UnitHit; via: string; edge: EdgeKind; direction: "in" | "out"; hops: number };

export type SliceResult = {
  id: string;
  path: string;
  form: SliceForm;
  start_line: number;
  end_line: number;
  text: string;
  tokens: number;
  truncated: boolean;
  /** The file changed on disk since it was indexed. */
  stale: boolean;
  index_hash: string;
};

export type MapResult = {
  engine_version: string;
  index_hash: string;
  text: string;
  units: string[];
  tokens: number;
  truncated: boolean;
};

export type RefreshReport = {
  files: number;
  added: number;
  changed: number;
  removed: number;
  touched: number;
  too_large: number;
  unreadable: number;
  syntax_errors: number;
  rebuilt: boolean;
  from_snapshot: boolean;
  snapshot_rejected?: string;
  log_replayed: number;
  log_problem?: string;
  changed_units: string[];
  changed_units_truncated: boolean;
  compacted: boolean;
  appended_bytes: number;
  walk_ms: number;
  parse_ms: number;
  build_ms: number;
  persist_ms: number;
  total_ms: number;
};

export type CacheCounters = { hits: number; misses: number; entries: number; weight: number };

export type CodeStats = {
  engine_version: string;
  index_hash: string;
  root: string;
  files: number;
  units: Record<string, number>;
  edges: Record<string, number>;
  terms: number;
  languages: string[];
  snapshot: string | null;
  store?: { generation: number; base_bytes: number; log_bytes: number };
  cache: { rank: CacheCounters; source: CacheCounters };
  last_refresh: RefreshReport;
};

// ---------------------------------------------------------------------------------------------
// Memory

export type MemoryKind = "fact" | "event" | "preference" | "procedure" | "episode" | "note" | "message";
export type MemoryStatus = "active" | "proposed" | "quarantined" | "retired" | "forgotten";
export type MemorySource = "agent" | "human" | "consolidation" | "import";

export type Provenance = {
  run_id: string;
  source: MemorySource;
  evidence?: string[];
  untrusted?: boolean;
};

/** A piece of code a memory is about; the memory is stale once the code's hash changes. */
export type Anchor = { path: string; unit?: string; hash?: string };

/** A memory to write. `provenance` defaults to the workspace's (see `openWorkspace`). */
export type Draft = {
  kind: MemoryKind;
  text: string;
  title?: string;
  /** Supporting source text, searchable at lower weight. */
  detail?: string;
  /** The slot this value fills; a newer value in the same scope and key supersedes it. */
  key?: string;
  /** Default `project`. */
  scope?: string;
  entities?: string[];
  tags?: string[];
  session?: string;
  /** RFC 3339 or YYYY-MM-DD. */
  valid_from?: string;
  valid_to?: string;
  expires_at?: string;
  /** Code it is about: `{ path, unit }`, or a unit id / path string. */
  anchors?: Array<Anchor | string>;
  provenance?: Provenance;
};

export type SnapshotRef = { seq: number; head: string };

export type WriteResult = {
  status: "added" | "proposed" | "quarantined" | "merged" | "rejected";
  id?: string;
  supersedes?: string[];
  superseded_by?: string;
  reasons?: string[];
};

export type WriteReport = { results: WriteResult[]; snapshot: SnapshotRef };

export type MemoryRanks = { lexical?: number; graph?: number; anchor?: number; time?: number };

export type MemoryHit = {
  id: string;
  kind: MemoryKind;
  scope: string;
  status: MemoryStatus;
  /** Why it has that status (the gate's findings, a reviewer's note). */
  status_reason?: string;
  key?: string;
  title?: string;
  text: string;
  detail?: string;
  entities?: string[];
  tags?: string[];
  session?: string;
  valid_from?: string;
  valid_to?: string;
  recorded_at: string;
  expires_at?: string;
  superseded_by?: string;
  anchors?: Anchor[];
  /** Code it is anchored to changed or disappeared since it was written. */
  stale: boolean;
  stale_anchors?: string[];
  moved?: Array<[string, string]>;
  runs: string[];
  sources: MemorySource[];
  /** Every write that produced it, with its evidence. */
  provenance: Provenance[];
  untrusted: boolean;
  helpful: number;
  harmful: number;
  flags?: string[];
  score?: number;
  ranks?: MemoryRanks;
};

export type SessionHit = { session: string; scope: string; score: number; items: string[]; when?: string };

export type SearchResult = {
  snapshot: SnapshotRef;
  hits: MemoryHit[];
  sessions?: SessionHit[];
  mentions: string[];
  window?: [string, string];
};

export type PackResult = { snapshot: SnapshotRef; text: string; items: string[]; tokens: number; truncated: boolean };

export type Timeline = { snapshot: SnapshotRef; entries: MemoryHit[] };

export type ForgetReport = { forgotten: string[]; snapshot: SnapshotRef };

export type ConsolidationReport = {
  expired: string[];
  promoted: string[];
  unreviewed: string[];
  harmful: string[];
  reanchored: string[];
  stale: string[];
  snapshot?: SnapshotRef;
};

export type MemoryStats = {
  engine_version: string;
  dir: string | null;
  snapshot: SnapshotRef;
  items: number;
  by_kind: Record<string, number>;
  by_status: Record<string, number>;
  scopes: Record<string, number>;
  /** The SQLite database holding memory (absent until the first write, or when not persisted). */
  store?: { path: string; db_bytes: number; wal_bytes: number; ops: number };
  cache: CacheCounters;
  opened: { from_store: boolean; migrated: boolean; replayed: number; problem?: string; ms: number };
};

// ---------------------------------------------------------------------------------------------
// Both

export type ContextPack = {
  /** Code outline then recalled memory, ready to put in a prompt. */
  text: string;
  tokens: number;
  code: MapResult;
  memory: PackResult;
};

export type WorkspaceStats = { engine_version: string; memory_version: string; code: CodeStats; memory: MemoryStats };

export type EngineInfo = {
  protocol: string;
  engine_version: string;
  memory_version: string;
  root: string;
  persist: boolean;
  methods: string[];
};

// ---------------------------------------------------------------------------------------------
// Evidence (design doc 24): a text corpus with an entity graph, multi-hop search, the requirement register

export type EvidenceDoc = { url: string; title?: string; text: string; kind?: string };

export type EvidencePassage = {
  /** `<url>#<n>`. */
  id: string;
  url: string;
  title: string;
  ord: number;
  text: string;
  start: number;
  end: number;
  entities: string[];
  read: boolean;
};

export type EvidenceHit = Omit<EvidencePassage, "start" | "end"> & { score: number; ranks: { lexical?: number; graph?: number } };

export type EvidenceStats = { documents: number; passages: number; entities: number; edges: number; read: number };

export type RequirementStatus = "pending" | "active" | "resolved" | "retired";

export type Requirement = {
  id: string;
  text: string;
  status: RequirementStatus;
  depends_on?: string[];
  answer?: string;
  evidence?: string[];
  reason?: string;
  notes?: string[];
};

export type RequirementRegister = { question: string; items: Requirement[] };

export type RegisterOp =
  | { op: "add"; id?: string; text: string; depends_on?: string[] }
  | { op: "activate"; id: string }
  | { op: "resolve"; id: string; answer: string; evidence: string[] }
  | { op: "retire"; id: string; reason: string; evidence: string[] }
  | { op: "note"; id: string; text: string }
  | { op: "reopen"; id: string; reason: string };

export type RegisterNext = {
  /** `work`: `item` needs evidence; `answer`: nothing is open; `blocked`: open items wait on retired ones. */
  status: "work" | "answer" | "blocked";
  item?: Requirement;
  /** Answers of the item's dependencies, to carry into its search. */
  carry: string[];
  query: string;
};

export type EvidencePack = { text: string; tokens: number; evidence: string[]; candidates: string[] };
