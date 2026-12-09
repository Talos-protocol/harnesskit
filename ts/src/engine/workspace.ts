/**
 * The workspace: code context and project memory for one directory.
 *
 * ```ts
 * const ws = await openWorkspace({ root: "/path/to/repo", runId: "run-42" });
 * const pack = await ws.context.pack("Refunds are charged twice when a discount applies");
 * const hits = await ws.memory.search("how do we run the billing tests");
 * await ws.memory.remember({ kind: "procedure", text: "Run make test-billing before submitting." });
 * await ws.close();
 * ```
 *
 * Opening starts the engine process (milliseconds); code is indexed on the first code call and
 * memory loaded on the first memory call. Workspaces opened on the same root in one process share
 * one engine process; it stops when the last of them is closed, and it never keeps an idle script
 * alive.
 */
import { resolve } from "node:path";
import { resolveEngineBinary } from "./binary.ts";
import { EngineError, ErrorCode } from "./errors.ts";
import { EngineTransport } from "./transport.ts";
import type {
  Anchor,
  EvidenceDoc,
  EvidenceHit,
  EvidencePack,
  EvidencePassage,
  EvidenceStats,
  RegisterNext,
  RegisterOp,
  RequirementRegister,
  CodeStats,
  ConsolidationReport,
  ContextPack,
  Direction,
  Draft,
  EdgeKind,
  EngineInfo,
  ExpandHit,
  ForgetReport,
  LocateResult,
  MapResult,
  MemoryHit,
  MemoryKind,
  MemoryStats,
  MemoryStatus,
  PackResult,
  Provenance,
  RefreshReport,
  SearchResult,
  SliceForm,
  SliceResult,
  SnapshotRef,
  Timeline,
  UnitHit,
  WorkspaceStats,
  WriteReport,
} from "./types.ts";

export type WorkspaceOptions = {
  /** Workspace root. Default: the current directory. */
  root?: string;
  /** Persist the code index and memory under `<root>/.harness/`. Default true. */
  persist?: boolean;
  /** Run id stamped on memories written without their own provenance. Default `local`. */
  runId?: string;
  /** Source stamped on memories written without their own provenance. Default `agent`. */
  source?: Provenance["source"];
  /** Parser threads (default: all cores). */
  threads?: number;
  /** Largest file indexed, in bytes. */
  maxFileBytes?: number;
  /** Minimum ms between automatic re-indexing before code queries. Default 1000. */
  refreshIntervalMs?: number;
  /** Per-request timeout in ms (0: none). Default 120000. */
  timeoutMs?: number;
  /** Engine binary (default: found automatically; see `resolveEngineBinary`). */
  bin?: string;
  /** Stop the engine process after this many ms without requests; it restarts on the next call. Default 30000 (0: never). */
  idleMs?: number;
};

export type SearchOptions = {
  k?: number;
  scopes?: string[];
  kinds?: MemoryKind[];
  /** Code units (`path::qualname`) or paths the question is about. */
  anchors?: string[];
  tags?: string[];
  session?: string;
  includeHistory?: boolean;
  includeProposed?: boolean;
  excludeStale?: boolean;
  includeDetail?: boolean;
  groupBySession?: boolean;
  /** When the question is asked (relative phrases and expiry are judged against it). */
  now?: string | Date;
  /** Answer as of this memory log position (pin it at the start of a run). */
  asOf?: number;
};

type Shared = { transport: EngineTransport; refs: number };
const shared = new Map<string, Shared>();

function iso(d: string | Date | undefined): string | undefined {
  return d === undefined ? undefined : d instanceof Date ? d.toISOString() : d;
}

function clean<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

function searchParams(query: string, o: SearchOptions = {}): Record<string, unknown> {
  return clean({
    query,
    k: o.k,
    scopes: o.scopes,
    kinds: o.kinds,
    anchors: o.anchors,
    tags: o.tags,
    session: o.session,
    include_history: o.includeHistory,
    include_proposed: o.includeProposed,
    exclude_stale: o.excludeStale,
    include_detail: o.includeDetail,
    group_by_session: o.groupBySession,
    now: iso(o.now),
    as_of: o.asOf,
  });
}

function anchorOf(a: Anchor | string): Anchor {
  if (typeof a !== "string") return a;
  const i = a.indexOf("::");
  return i >= 0 ? { path: a.slice(0, i), unit: a } : { path: a };
}

/** Code context: search, outline, definitions, relations and source. */
export class CodeApi {
  private readonly t: EngineTransport;

  constructor(t: EngineTransport) {
    this.t = t;
  }

  /** Rank the files and units a task, issue, question or stack trace is about. */
  locate(query: string, o: { maxFiles?: number; maxUnits?: number } = {}): Promise<LocateResult> {
    return this.t.request("code.locate", clean({ query, max_files: o.maxFiles, max_units: o.maxUnits }));
  }

  /** A query-free outline (`path: Name, other_name`, non-test files first) within a token budget. */
  outline(o: { budgetTokens?: number } = {}): Promise<MapResult> {
    return this.t.request("code.outline", clean({ budget_tokens: o.budgetTokens }));
  }

  /** A ranked outline (`path`, then `line: signature`) within a token budget. */
  map(query: string, o: { budgetTokens?: number } = {}): Promise<MapResult> {
    return this.t.request("code.map", clean({ query, budget_tokens: o.budgetTokens }));
  }

  /** Definitions by bare name, qualname, dotted path or unit id. */
  async symbol(name: string, o: { limit?: number } = {}): Promise<UnitHit[]> {
    const r = await this.t.request<{ units: UnitHit[] }>("code.symbol", clean({ name, limit: o.limit }));
    return r.units;
  }

  /** Units related to `ids` by calls, imports, inheritance or containment. */
  async expand(
    ids: string | string[],
    o: { edges?: EdgeKind[]; direction?: Direction; hops?: number; limit?: number } = {},
  ): Promise<ExpandHit[]> {
    const r = await this.t.request<{ hits: ExpandHit[] }>(
      "code.expand",
      clean({ ids: Array.isArray(ids) ? ids : [ids], edges: o.edges, direction: o.direction, hops: o.hops, limit: o.limit }),
    );
    return r.hits;
  }

  /** A unit's text: `signature`, `skeleton`, `body` (default) or the whole `file`. */
  slice(id: string, o: { form?: SliceForm; maxTokens?: number } = {}): Promise<SliceResult> {
    return this.t.request("code.slice", clean({ id, form: o.form, max_tokens: o.maxTokens }));
  }

  /** The innermost units covering 1-based inclusive line ranges of a file (diff hunks, stack frames). */
  async unitsAt(path: string, ranges: Array<[number, number]>): Promise<UnitHit[]> {
    const r = await this.t.request<{ units: UnitHit[] }>("code.units_at", { path, ranges });
    return r.units;
  }

  /** Re-index changed files now (queries also do this on their own). */
  refresh(): Promise<RefreshReport> {
    return this.t.request("code.refresh");
  }

  stats(): Promise<CodeStats> {
    return this.t.request("code.stats");
  }
}

/** Project memory: gated writes, hybrid search, timelines, review and forgetting. */
export class MemoryApi {
  private readonly t: EngineTransport;
  private readonly provenance: () => Provenance;

  constructor(t: EngineTransport, provenance: () => Provenance) {
    this.t = t;
    this.provenance = provenance;
  }

  /**
   * Write memories through the gate in one durable batch. Drafts without provenance get the
   * workspace's. Anchors may be unit ids or paths; their hashes are filled in from the code.
   */
  remember(drafts: Draft | Draft[], o: { now?: string | Date } = {}): Promise<WriteReport> {
    const list = (Array.isArray(drafts) ? drafts : [drafts]).map((d) =>
      clean({ ...d, anchors: d.anchors?.map(anchorOf), provenance: d.provenance ?? this.provenance() }),
    );
    return this.t.request("memory.remember", clean({ drafts: list, now: iso(o.now) }));
  }

  /** Memories relevant to a question, best first; current values only unless asked. */
  search(query: string, o: SearchOptions = {}): Promise<SearchResult> {
    return this.t.request("memory.search", searchParams(query, o));
  }

  /** The search rendered as a prompt-ready block within a token budget. */
  pack(query: string, o: SearchOptions & { budgetTokens?: number } = {}): Promise<PackResult> {
    return this.t.request("memory.pack", { ...searchParams(query, o), ...clean({ budget_tokens: o.budgetTokens }) });
  }

  /** Items by id, with their detail (as of log position `asOf` when given). */
  async get(ids: string | string[], o: { asOf?: number } = {}): Promise<MemoryHit[]> {
    const r = await this.t.request<{ items: MemoryHit[] }>("memory.get", clean({ ids: Array.isArray(ids) ? ids : [ids], as_of: o.asOf }));
    return r.items;
  }

  /** Every value a key has had, or every memory about an entity or in a session, oldest first. */
  timeline(q: { key?: string; entity?: string; session?: string; scope?: string; limit?: number }): Promise<Timeline> {
    return this.t.request("memory.timeline", clean(q));
  }

  /** Items by status, kind, scope or tags, newest first or by feedback (review queues, audits, playbooks). */
  async list(
    q: {
      scope?: string;
      kinds?: MemoryKind[];
      statuses?: MemoryStatus[];
      afterSeq?: number;
      /** All of these tags. */
      tags?: string[];
      /** At least one of these tags. */
      anyTags?: string[];
      order?: "newest" | "feedback";
      asOf?: number;
      limit?: number;
      /** Return each item's `detail`. */
      includeDetail?: boolean;
    } = {},
  ): Promise<MemoryHit[]> {
    const r = await this.t.request<{ items: MemoryHit[] }>(
      "memory.list",
      clean({
        scope: q.scope,
        kinds: q.kinds,
        statuses: q.statuses,
        after_seq: q.afterSeq,
        tags: q.tags,
        any_tags: q.anyTags,
        order: q.order,
        as_of: q.asOf,
        limit: q.limit,
        include_detail: q.includeDetail,
      }),
    );
    return r.items;
  }

  /** Report whether a recalled memory helped this run. */
  async feedback(id: string, helpful: boolean, o: { runId?: string; now?: string | Date } = {}): Promise<SnapshotRef> {
    const r = await this.t.request<{ snapshot: SnapshotRef }>(
      "memory.feedback",
      clean({ id, helpful, run_id: o.runId ?? this.provenance().run_id, now: iso(o.now) }),
    );
    return r.snapshot;
  }

  /** Accept or reject a proposed or quarantined item. */
  async review(id: string, accept: boolean, o: { reason?: string; now?: string | Date } = {}): Promise<SnapshotRef> {
    const r = await this.t.request<{ snapshot: SnapshotRef }>("memory.review", clean({ id, accept, reason: o.reason, now: iso(o.now) }));
    return r.snapshot;
  }

  /** Forget items: their text leaves memory and the disk. Selectors combine with AND. */
  forget(selector: { ids?: string[]; scope?: string; key?: string; session?: string }, o: { reason?: string; now?: string | Date } = {}): Promise<ForgetReport> {
    return this.t.request("memory.forget", clean({ ...selector, reason: o.reason, now: iso(o.now) }));
  }

  /** Expire, promote, retire and re-anchor. */
  consolidate(o: { now?: string | Date } = {}): Promise<ConsolidationReport> {
    return this.t.request("memory.consolidate", clean({ now: iso(o.now) }));
  }

  /** Fold the log into a new snapshot now. */
  compact(): Promise<MemoryStats> {
    return this.t.request("memory.compact");
  }

  stats(): Promise<MemoryStats> {
    return this.t.request("memory.stats");
  }

  /** The current log position, to pin reads at (`asOf`). */
  async snapshot(): Promise<SnapshotRef> {
    return (await this.stats()).snapshot;
  }
}

/**
 * The evidence engine (doc 24): a named text collection with an entity graph, multi-hop search
 * (BM25 fused with a PageRank walk from the query's entities, the answers carried from earlier
 * hops and what was read), bridges to the next hop, the requirement register and context packs.
 * Collections live in the engine process; re-adding documents is idempotent.
 */
export class EvidenceApi {
  private readonly t: EngineTransport;

  constructor(t: EngineTransport) {
    this.t = t;
  }

  add(collection: string, docs: EvidenceDoc[]): Promise<{ added: number; passages: number; stats: EvidenceStats }> {
    return this.t.request("evidence.add", { collection, docs: docs.map((d) => clean({ url: d.url, title: d.title ?? "", text: d.text, kind: d.kind })) });
  }

  async search(collection: string, query: string, o: { carry?: string[]; seeds?: string[]; k?: number; unreadOnly?: boolean } = {}): Promise<EvidenceHit[]> {
    const r = await this.t.request<{ hits: EvidenceHit[] }>("evidence.search", clean({ collection, query, carry: o.carry, seeds: o.seeds, k: o.k, unread_only: o.unreadOnly }));
    return r.hits;
  }

  /** Mark passages (ids) or whole documents (urls) read, and return them. */
  async read(collection: string, refs: string[]): Promise<EvidencePassage[]> {
    return (await this.t.request<{ passages: EvidencePassage[] }>("evidence.read", { collection, refs })).passages;
  }

  /** Unread passages sharing an entity with `from`, fused with relevance to `focus` when given. */
  async bridges(collection: string, from: string[], o: { focus?: string; k?: number } = {}): Promise<EvidenceHit[]> {
    return (await this.t.request<{ hits: EvidenceHit[] }>("evidence.bridges", clean({ collection, from, focus: o.focus, k: o.k }))).hits;
  }

  /**
   * Apply an operation to a requirement register (pure: the caller keeps the state). With a
   * collection, cited evidence must exist there and have been read.
   */
  register(register: RequirementRegister, op?: RegisterOp, o: { collection?: string } = {}): Promise<{ register: RequirementRegister; next: RegisterNext }> {
    return this.t.request("evidence.register", clean({ register, op, collection: o.collection }));
  }

  pack(collection: string, register: RequirementRegister, o: { budgetTokens?: number } = {}): Promise<EvidencePack> {
    return this.t.request("evidence.pack", clean({ collection, register, budget_tokens: o.budgetTokens }));
  }

  stats(collection: string): Promise<EvidenceStats> {
    return this.t.request("evidence.stats", { collection });
  }

  async drop(collection: string): Promise<boolean> {
    return (await this.t.request<{ dropped: boolean }>("evidence.drop", { collection })).dropped;
  }
}

/** Code and memory together. */
export class ContextApi {
  private readonly t: EngineTransport;

  constructor(t: EngineTransport) {
    this.t = t;
  }

  /**
   * Everything known about a task in one budget: a ranked code outline, then memories about the
   * task and about that code, flagged when their code changed since.
   */
  pack(
    task: string,
    o: { budgetTokens?: number; codeShare?: number; scopes?: string[]; now?: string | Date; asOf?: number } = {},
  ): Promise<ContextPack> {
    return this.t.request(
      "context.pack",
      clean({ task, budget_tokens: o.budgetTokens, code_share: o.codeShare, scopes: o.scopes, now: iso(o.now), as_of: o.asOf }),
    );
  }
}

export class Workspace {
  readonly root: string;
  readonly code: CodeApi;
  readonly memory: MemoryApi;
  readonly context: ContextApi;
  readonly evidence: EvidenceApi;
  private closed = false;
  private readonly key: string;
  private readonly entry: Shared;

  constructor(root: string, key: string, entry: Shared, provenance: Provenance) {
    this.key = key;
    this.entry = entry;
    this.root = root;
    this.code = new CodeApi(entry.transport);
    this.memory = new MemoryApi(entry.transport, () => provenance);
    this.context = new ContextApi(entry.transport);
    this.evidence = new EvidenceApi(entry.transport);
  }

  /** Code and memory stats (opens both engines). */
  stats(): Promise<WorkspaceStats> {
    return this.entry.transport.request("stats");
  }

  /** Protocol and versions of the running engine. */
  async info(): Promise<EngineInfo> {
    await this.entry.transport.request("memory.stats");
    return this.entry.transport.info as EngineInfo;
  }

  /** Release this handle; the engine stops when the last handle on the root is closed. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.entry.refs -= 1;
    if (this.entry.refs <= 0) {
      shared.delete(this.key);
      await this.entry.transport.close();
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Open the workspace at `root` (default: the current directory). */
export async function openWorkspace(opts: WorkspaceOptions = {}): Promise<Workspace> {
  const root = resolve(opts.root ?? ".");
  const persist = opts.persist ?? true;
  const key = JSON.stringify([root, persist, opts.threads, opts.maxFileBytes, opts.refreshIntervalMs, opts.bin]);
  let entry = shared.get(key);
  if (!entry) {
    const bin = opts.bin ?? resolveEngineBinary();
    const init = clean({
      root,
      persist,
      threads: opts.threads,
      max_file_bytes: opts.maxFileBytes,
      refresh_interval_ms: opts.refreshIntervalMs,
      client: { name: "harnesskit-ts" },
    });
    entry = {
      transport: new EngineTransport({ bin, args: ["serve", "--root", root], init, timeoutMs: opts.timeoutMs ?? 120_000, idleMs: opts.idleMs ?? 30_000 }),
      refs: 0,
    };
    shared.set(key, entry);
  }
  entry.refs += 1;
  const ws = new Workspace(root, key, entry, {
    run_id: opts.runId ?? "local",
    source: opts.source ?? "agent",
    evidence: [],
  });
  try {
    // Start the engine now so a bad root or a missing binary fails here, not on first use.
    await entry.transport.request("memory.stats");
  } catch (e) {
    await ws.close();
    throw e instanceof EngineError ? e : new EngineError(ErrorCode.NotFound, String(e));
  }
  return ws;
}

/** Open a workspace, run `fn`, and close it. */
export async function withWorkspace<T>(opts: WorkspaceOptions, fn: (ws: Workspace) => Promise<T>): Promise<T> {
  const ws = await openWorkspace(opts);
  try {
    return await fn(ws);
  } finally {
    await ws.close();
  }
}
