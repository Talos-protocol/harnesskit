/**
 * HarnessKit memory (doc 16 §3.6, doc 21): project notes, procedural playbooks and run episodes,
 * stored and ranked by the Rust memory engine (`hk-memory`, through `ts/src/engine`). This module
 * maps the harness's vocabulary onto engine items and adds the run semantics; it holds no storage
 * or ranking of its own.
 *
 * | Harness concept | Engine item |
 * |---|---|
 * | project note | `kind: "note"` (title, body as text, tags, file anchors); agent notes start proposed |
 * | playbook bullet | `kind: "procedure"`, tags `harness:<name>` and `phase:<id>`, a slot key per bullet (an update supersedes), feedback for helpful/harmful |
 * | episode | `kind: "episode"`: symptom as title, symptom/cause/fix as text, links as detail, the run as session |
 *
 * Modes: `live` reads and writes the current memory. `frozen` pins the log position at open (or
 * the recorded one, for a resumed run) and answers every read as of it; writes throw. `off` reads
 * nothing and writes nothing.
 *
 * Reads return promises and, with a `DurableContext`, are journaled as `pure` activities named
 * `memory.<op>`, so a replayed run gets the recorded result even if memory changed since. Writes are
 * idempotent in the engine (content-addressed items merge), so re-executing one on replay is harmless.
 */
import { openWorkspace, type MemoryHit, type Workspace } from "../engine/index.ts";
import { EngineError, ErrorCode } from "../engine/errors.ts";
import type { Tool } from "../runtime/tool.ts";
import { memoryTools, type MemoryToolOptions, type RawMemory } from "./tools.ts";
import type {
  Anchor,
  Bullet,
  BulletDelta,
  ConsolidationReport,
  Episode,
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

export type ProjectMemory = {
  /** At most 200 lines: `- [id] Title — hook`, `(stale)` appended when an anchored file changed. */
  index(): Promise<string>;
  read(id: string): Promise<Note | undefined>;
  search(q: string, k?: number): Promise<NoteHit[]>;
  /** Gate a note and store it as a proposal (served once a second run or a person confirms it). */
  propose(note: NoteDraft, provenance: Provenance): Promise<ProposalResult>;
};

export type ProceduralMemory = {
  /** This harness's bullets for `phase` (and phase `*`), most helpful first. */
  top(phase: string, k?: number): Promise<Bullet[]>;
  /** Apply a playbook delta: add, update (supersedes), tag helpful or harmful, remove. Gated by the engine. */
  propose(delta: BulletDelta, provenance: Provenance): Promise<ProposalResult>;
};

export type EpisodeRecordResult = { status: "recorded" | "duplicate" | "rejected" | "skipped"; id?: string; reasons: string[] };

export type EpisodicMemory = {
  /** Store a past run. Secrets are redacted by the engine; identical episodes are stored once. */
  record(episode: Episode): Promise<EpisodeRecordResult>;
  search(q: string, k?: number): Promise<Episode[]>;
};

export type ReviewItem = {
  id: string;
  /** `note`, `bullet` (a playbook procedure), or another memory kind. */
  kind: string;
  /** `pending`: waits for another run or a person. `quarantined`: the write gate held it; only a person can promote it. */
  state: "pending" | "quarantined";
  title: string;
  body?: string;
  /** The playbook a bullet belongs to. */
  harness?: string;
  provenance: Provenance[];
  /** The write gate's reasons (`untrusted`, injection findings, …). */
  reasons: string[];
  created: string;
};

export type ReviewApproval = { id: string; kind: string; /** The item served from now on. */ promoted: string };
export type ReviewRejection = { id: string; kind: string };
export type ApproveOptions = { /** Who approved (recorded in the reason). Default "review". */ by?: string; evidence?: string[] };

export type MemoryReview = {
  /** Pending, then quarantined, oldest first. */
  list(): Promise<ReviewItem[]>;
  /** Accept an item (exact id or unique prefix). */
  approve(id: string, opts?: ApproveOptions): Promise<ReviewApproval>;
  /** Retire an item (exact id or unique prefix). */
  reject(id: string): Promise<ReviewRejection>;
};

/**
 * One (gate, kind) tally: how many rejections it made and how many of them were of work that was in
 * fact right. `source` says how the labels were obtained: `replay` (an offline replay against a
 * benchmark's ground truth, exact) or `run` (a run's own evidence: the work it rejected was later
 * accepted unchanged).
 */
export type CheckStat = { gate: string; kind: string; rejections: number; false_rejections: number; source: "replay" | "run" };

/** Calibration per `gate|kind` (and `gate|*` for the gate overall): summed tallies and precision (null without rejections). */
export type CheckCalibration = Record<string, { rejections: number; false_rejections: number; precision: number | null }>;

export type CheckMemory = {
  /** This harness's tallies, summed over the most recent records (journaled read). */
  calibration(): Promise<CheckCalibration>;
  /** Store tallies (live memory only; skipped when off, throws when frozen). Returns how many were written. */
  record(stats: CheckStat[], provenance: Provenance): Promise<number>;
};

/** Facts about the repository the harness learns once and reuses (`test_command`, `lint_command`, …). */
export type FactMemory = {
  /** The current value for `key`, or undefined (journaled read). */
  get(key: string): Promise<string | undefined>;
  /** Set `key`; a newer value supersedes the older one. Live memory only. */
  set(key: string, value: string, provenance: Provenance): Promise<ProposalResult>;
};

export type Memory = {
  readonly mode: MemoryMode;
  readonly harness: string;
  readonly root: string;
  readonly project: ProjectMemory;
  readonly procedural: ProceduralMemory;
  readonly episodic: EpisodicMemory;
  /** Gate calibration (doc 22 §5). */
  readonly checks: CheckMemory;
  /** Repository facts. */
  readonly facts: FactMemory;
  /**
   * The memory the run reads: `hk-memory:<seq>:<head>` (a log position and its chain hash). Frozen:
   * the position pinned at open. Live: the current one (record it in the run manifest). Off: `"off"`.
   */
  snapshot(): Promise<string>;
  /** Expire, promote (≥ 2 independent runs or a person), retire harmful procedures, re-anchor and report stale notes. */
  consolidate(): Promise<ConsolidationReport>;
  /** Human review of proposed and quarantined items. */
  readonly review: MemoryReview;
  /** `memory_search` and `memory_note`; none when memory is off. */
  tools(opts?: MemoryToolOptions): Tool[];
  /** Release the engine handle. */
  close(): Promise<void>;
};

export class MemoryFrozenError extends Error {
  readonly snapshot: string;
  constructor(op: string, snapshot: string) {
    super(`memory is frozen (snapshot ${snapshot}): ${op} rejected; open memory in "live" mode to write`);
    this.name = "MemoryFrozenError";
    this.snapshot = snapshot;
  }
}

const DEFAULT_K = 5;
const INDEX_LINES = 200;
const SNAPSHOT = /^hk-memory:(\d+):([0-9a-f]*)$/;

const harnessTag = (h: string) => `harness:${h}`;
const CHECK_TAG = "check";
const CHECK_SCOPE = "checks";
/** Calibration sums the most recent records only, so a check's standing follows recent behaviour. */
const CHECK_WINDOW = 2000;
const FACT_TAG = "repo-fact";
const phaseTag = (p: string) => `phase:${p}`;

function hookOf(body: string): string {
  const line = body.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

function provenanceOf(h: MemoryHit): Provenance[] {
  return h.provenance.map((p) => ({
    run_id: p.run_id,
    source: p.source,
    evidence: p.evidence ?? [],
    ts: h.recorded_at,
    ...(p.untrusted ? { untrusted: true } : {}),
  }));
}

function noteOf(h: MemoryHit): Note {
  return {
    id: h.id,
    title: h.title ?? "",
    hook: hookOf(h.text),
    tags: h.tags ?? [],
    provenance: provenanceOf(h),
    anchors: (h.anchors ?? []).map((a) => ({ path: a.path, sha256: a.hash ?? "" })),
    created: h.recorded_at,
    updated: h.recorded_at,
    body: h.text,
    stale: h.stale,
    stale_anchors: h.stale_anchors ?? [],
  };
}

function episodeOf(h: MemoryHit, harness: string): Episode {
  const field = (name: string) =>
    h.text
      .split("\n")
      .find((l) => l.startsWith(`${name}: `))
      ?.slice(name.length + 2) ?? "";
  return {
    run_id: h.session ?? h.runs[0] ?? "",
    harness: (h.tags ?? []).find((t) => t.startsWith("harness:"))?.slice(8) ?? harness,
    symptom: h.title ?? h.text.split("\n")[0] ?? "",
    cause: field("cause"),
    fix: field("fix"),
    links: (h.detail ?? "").split("\n").filter(Boolean),
    ts: h.valid_from ?? h.recorded_at,
  };
}

function bulletOf(h: MemoryHit): Bullet {
  return {
    id: h.id,
    phase: (h.tags ?? []).find((t) => t.startsWith("phase:"))?.slice(6) ?? "*",
    text: h.text,
    helpful: h.helpful,
    harmful: h.harmful,
    created_from: h.runs[0] ?? "",
  };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "x";
}

function wireProvenance(p: Provenance) {
  return {
    run_id: p.run_id,
    source: p.source,
    evidence: p.evidence,
    ...(p.untrusted ? { untrusted: true } : {}),
  };
}

function anchorOf(a: string | Anchor): { path: string; hash?: string } {
  return typeof a === "string" ? { path: a.replace(/^\.\//, "") } : { path: a.path, ...(a.sha256 ? { hash: a.sha256 } : {}) };
}

export function openMemory(opts: MemoryOptions): Memory {
  const { root, harness, mode, ctx } = opts;
  if (mode !== "live" && mode !== "frozen" && mode !== "off") throw new Error(`openMemory: unknown mode ${String(mode)}`);
  const off = mode === "off";
  const clock = opts.clock ?? (() => new Date().toISOString());

  let wsP: Promise<Workspace> | undefined;
  const engine = (): Promise<Workspace> => (wsP ??= openWorkspace({ root, persist: opts.persist ?? true, runId: `harness:${harness}` }));

  // Frozen: the pinned position. Resolved on first use (or by `snapshot()` when the run starts).
  let pinP: Promise<{ seq: number; head: string }> | undefined;
  const pinned = (): Promise<{ seq: number; head: string }> =>
    (pinP ??= (async () => {
      const now = await (await engine()).memory.snapshot();
      if (opts.expectSnapshot === undefined) return now;
      const m = SNAPSHOT.exec(opts.expectSnapshot);
      if (!m) throw new Error(`memory snapshot mismatch: expected ${opts.expectSnapshot}, which is not an engine snapshot id`);
      const seq = Number(m[1]);
      const head = m[2]!;
      if (seq > now.seq || (seq === now.seq && head !== now.head)) {
        throw new Error(`memory snapshot mismatch: expected ${opts.expectSnapshot}, found hk-memory:${now.seq}:${now.head}`);
      }
      return { seq, head };
    })());
  const asOf = async (): Promise<number | undefined> => (mode === "frozen" ? (await pinned()).seq : undefined);
  const snapshotId = async (): Promise<string> => {
    if (off) return "off";
    const s = mode === "frozen" ? await pinned() : await (await engine()).memory.snapshot();
    return `hk-memory:${s.seq}:${s.head}`;
  };

  /** Journal a read when a durable context is attached; replay returns the recorded result. */
  const journaled = async <T>(op: string, input: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => {
    if (!ctx) return fn();
    const out = await ctx.activity(`memory.${op}`, { harness, mode, ...input }, async () => ((await fn()) ?? null) as T, { effect: "pure" });
    return (out ?? undefined) as T;
  };

  /** Every write goes through here: off → skipped, frozen → throws. */
  const write = async <T>(op: string, skipped: T, fn: (ws: Workspace) => Promise<T>): Promise<T> => {
    if (off) return skipped;
    if (mode === "frozen") throw new MemoryFrozenError(op, await snapshotId());
    return fn(await engine());
  };
  const skipped: ProposalResult = { status: "skipped", reasons: ["memory.off"] };

  const proposalOf = (r: { status: string; id?: string; reasons?: string[] }, fresh: "proposed" | "accepted"): ProposalResult => {
    const reasons = r.reasons ?? [];
    switch (r.status) {
      case "added":
        return { status: "accepted", ...(r.id ? { id: r.id } : {}), reasons };
      case "proposed":
        return { status: fresh, ...(r.id ? { id: r.id } : {}), reasons };
      case "merged":
        return { status: "merged", ...(r.id ? { id: r.id } : {}), reasons };
      case "quarantined":
        return { status: "quarantined", ...(r.id ? { id: r.id } : {}), reasons };
      default:
        return { status: "rejected", reasons };
    }
  };

  const raw: RawMemory = {
    async search(q, k, kinds) {
      if (off || !q.trim()) return [];
      const ws = await engine();
      const at = await asOf();
      const r = await ws.memory.search(q, { k, ...(kinds ? { kinds } : {}), includeDetail: true, ...(at !== undefined ? { asOf: at } : {}) });
      return r.hits;
    },
    async get(id) {
      if (off) return undefined;
      try {
        const at = await asOf();
        const [h] = await (await engine()).memory.get(id, at !== undefined ? { asOf: at } : {});
        return h && h.status === "active" ? h : undefined;
      } catch (e) {
        if (e instanceof EngineError && e.code === ErrorCode.UnknownItem) return undefined;
        throw e;
      }
    },
    proposeNote: (note, prov) =>
      write("project.propose", skipped, async (ws) => {
        const r = await ws.memory.remember(
          {
            kind: "note",
            title: note.title,
            text: note.body,
            ...(note.tags?.length ? { tags: note.tags } : {}),
            ...(note.anchors?.length ? { anchors: note.anchors.map(anchorOf) } : {}),
            provenance: wireProvenance(prov),
          },
          { now: clock() },
        );
        return proposalOf(r.results[0]!, "proposed");
      }),
    now: clock,
  };

  const project: ProjectMemory = {
    index: () =>
      journaled("index", {}, async () => {
        if (off) return "";
        const ws = await engine();
        const at = await asOf();
        const notes = await ws.memory.list({ kinds: ["note"], statuses: ["active"], limit: INDEX_LINES, ...(at !== undefined ? { asOf: at } : {}) });
        return notes
          .map((h) => {
            const hook = hookOf(h.text);
            return `- [${h.id}] ${h.title ?? ""}${hook ? ` — ${hook}` : ""}${h.stale ? " (stale)" : ""}`;
          })
          .join("\n");
      }),
    read: (id) => journaled("read", { id }, async () => {
      const h = await raw.get(id);
      return h && h.kind === "note" ? noteOf(h) : undefined;
    }),
    search: (q, k = DEFAULT_K) =>
      journaled("search", { q, k }, async () =>
        (await raw.search(q, k, ["note"])).map((h) => ({ id: h.id, title: h.title ?? "", hook: hookOf(h.text), tags: h.tags ?? [], score: h.score ?? 0, stale: h.stale })),
      ),
    propose: (note, prov) => raw.proposeNote(note, prov),
  };

  const procedural: ProceduralMemory = {
    top: (phase, k = DEFAULT_K) =>
      journaled("top", { phase, k }, async () => {
        if (off) return [];
        const ws = await engine();
        const at = await asOf();
        const items = await ws.memory.list({
          kinds: ["procedure"],
          statuses: ["active"],
          tags: [harnessTag(harness)],
          anyTags: [phaseTag(phase), phaseTag("*")],
          order: "feedback",
          limit: k,
          ...(at !== undefined ? { asOf: at } : {}),
        });
        return items.filter((h) => !h.superseded_by).map(bulletOf);
      }),
    propose: (delta, prov) =>
      write("procedural.propose", skipped, async (ws) => {
        const now = clock();
        switch (delta.op) {
          case "add": {
            const r = await ws.memory.remember(
              {
                kind: "procedure",
                text: delta.text,
                key: `playbook.${slug(harness)}.${slug(delta.phase)}.${slug(delta.id ?? delta.text)}`,
                tags: [harnessTag(harness), phaseTag(delta.phase)],
                provenance: wireProvenance(prov),
              },
              { now },
            );
            return proposalOf(r.results[0]!, "accepted");
          }
          case "update": {
            const [old] = await ws.memory.get(delta.id).catch(() => []);
            if (!old || old.kind !== "procedure") return { status: "rejected", reasons: [`unknown bullet ${delta.id}`] };
            const r = await ws.memory.remember(
              {
                kind: "procedure",
                text: delta.text,
                key: old.key ?? `playbook.${slug(harness)}.${old.id}`,
                tags: old.tags ?? [harnessTag(harness)],
                provenance: wireProvenance(prov),
              },
              { now },
            );
            return proposalOf(r.results[0]!, "accepted");
          }
          case "tag_helpful":
          case "tag_harmful":
            try {
              await ws.memory.feedback(delta.id, delta.op === "tag_helpful", { runId: prov.run_id, now });
              return { status: "accepted", id: delta.id, reasons: [] };
            } catch (e) {
              return { status: "rejected", reasons: [e instanceof Error ? e.message : String(e)] };
            }
          case "remove":
            try {
              await ws.memory.review(delta.id, false, { reason: `removed by ${prov.source} ${prov.run_id}`, now });
              return { status: "accepted", id: delta.id, reasons: [] };
            } catch (e) {
              return { status: "rejected", reasons: [e instanceof Error ? e.message : String(e)] };
            }
        }
      }),
  };

  const episodic: EpisodicMemory = {
    record: (e) =>
      write<EpisodeRecordResult>("episodic.record", { status: "skipped", reasons: ["memory.off"] }, async (ws) => {
        const text = [e.symptom.trim(), e.cause.trim() && `cause: ${e.cause.trim()}`, e.fix.trim() && `fix: ${e.fix.trim()}`].filter(Boolean).join("\n");
        if (!e.symptom.trim()) return { status: "rejected", reasons: ["empty:symptom"] };
        const r = await ws.memory.remember(
          {
            kind: "episode",
            title: e.symptom.trim(),
            text,
            ...(e.links.length ? { detail: e.links.join("\n") } : {}),
            tags: [harnessTag(e.harness || harness)],
            session: e.run_id,
            valid_from: e.ts,
            provenance: { run_id: e.run_id, source: "agent", evidence: e.links.length ? e.links : [`run:${e.run_id}`] },
          },
          { now: clock() },
        );
        const w = r.results[0]!;
        if (w.status === "added") return { status: "recorded", id: w.id!, reasons: [] };
        if (w.status === "merged") return { status: "duplicate", id: w.id!, reasons: w.reasons ?? [] };
        return { status: "rejected", reasons: [w.status, ...(w.reasons ?? [])] };
      }),
    search: (q, k = DEFAULT_K) => journaled("episodes.search", { q, k }, async () => (await raw.search(q, k, ["episode"])).map((h) => episodeOf(h, harness))),
  };

  const checks: CheckMemory = {
    calibration: () =>
      journaled("checks.calibration", {}, async () => {
        const out: CheckCalibration = {};
        if (off) return out;
        const ws = await engine();
        const at = await asOf();
        const items = await ws.memory.list({ kinds: ["event"], statuses: ["active"], tags: [harnessTag(harness), CHECK_TAG], order: "newest", limit: CHECK_WINDOW, includeDetail: true, ...(at !== undefined ? { asOf: at } : {}) });
        for (const h of items) {
          let st: Partial<CheckStat>;
          try {
            st = JSON.parse(h.detail ?? "{}") as Partial<CheckStat>;
          } catch {
            continue;
          }
          if (typeof st.gate !== "string" || typeof st.kind !== "string") continue;
          const rej = Math.max(0, Number(st.rejections) || 0);
          const fr = Math.min(rej, Math.max(0, Number(st.false_rejections) || 0));
          for (const key of [`${st.gate}|${st.kind}`, `${st.gate}|*`]) {
            const c = (out[key] ??= { rejections: 0, false_rejections: 0, precision: null });
            c.rejections += rej;
            c.false_rejections += fr;
            c.precision = c.rejections ? Math.round(((c.rejections - c.false_rejections) / c.rejections) * 1000) / 1000 : null;
          }
        }
        return out;
      }),
    record: (stats, prov) =>
      write("checks.record", 0, async (ws) => {
        const rows = stats.filter((st) => st.rejections > 0);
        if (!rows.length) return 0;
        const now = clock();
        const r = await ws.memory.remember(
          rows.map((st) => ({
            kind: "event" as const,
            scope: CHECK_SCOPE,
            title: `check ${st.gate} (${st.kind})`,
            text: `Check ${st.gate}, kind ${st.kind}: ${st.rejections} rejection(s), ${st.false_rejections} of work that was right (${st.source}, run ${prov.run_id}).`,
            detail: JSON.stringify({ gate: st.gate, kind: st.kind, rejections: st.rejections, false_rejections: st.false_rejections, source: st.source }),
            tags: [harnessTag(harness), CHECK_TAG, `gate:${st.gate}`],
            session: prov.run_id,
            provenance: wireProvenance(prov),
          })),
          { now },
        );
        return r.results.filter((w) => w.status === "added").length;
      }),
  };

  const factKey = (key: string) => `repo.${slug(key)}`;
  const facts: FactMemory = {
    get: (key) =>
      journaled("facts.get", { key }, async () => {
        if (off) return undefined;
        const ws = await engine();
        const at = await asOf();
        const items = await ws.memory.list({ kinds: ["fact"], statuses: ["active"], tags: [FACT_TAG, `fact:${slug(key)}`], order: "newest", limit: 5, includeDetail: true, ...(at !== undefined ? { asOf: at } : {}) });
        const h = items.find((i) => !i.superseded_by && i.key === factKey(key));
        return h?.detail ?? undefined;
      }),
    set: (key, value, prov) =>
      write("facts.set", skipped, async (ws) => {
        const r = await ws.memory.remember(
          { kind: "fact", key: factKey(key), title: `repository ${key}`, text: `The repository's ${key.replace(/_/g, " ")} is: ${value}`, detail: value, tags: [FACT_TAG, `fact:${slug(key)}`], provenance: wireProvenance(prov) },
          { now: clock() },
        );
        return proposalOf(r.results[0]!, "accepted");
      }),
  };

  const findReviewable = async (ws: Workspace, id: string): Promise<MemoryHit> => {
    const items = await ws.memory.list({ statuses: ["proposed", "quarantined"], limit: 10_000 });
    const exact = items.find((h) => h.id === id);
    if (exact) return exact;
    const hits = id ? items.filter((h) => h.id.startsWith(id)) : [];
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new Error(`memory proposal id "${id}" is ambiguous: ${hits.map((h) => h.id).join(", ")}`);
    throw new Error(`no memory proposal "${id}"`);
  };
  const reviewKind = (h: MemoryHit) => (h.kind === "procedure" ? "bullet" : h.kind);
  const needsLive = (op: string) => {
    if (off) throw new Error(`memory is off: ${op} rejected; open memory in "live" mode to review`);
  };

  const review: MemoryReview = {
    async list() {
      if (off) return [];
      const ws = await engine();
      const items = await ws.memory.list({ statuses: ["proposed", "quarantined"], limit: 10_000 });
      return items
        .map((h): ReviewItem => ({
          id: h.id,
          kind: reviewKind(h),
          state: h.status === "quarantined" ? "quarantined" : "pending",
          title: h.title ?? (h.kind === "procedure" ? `${bulletOf(h).phase}: ${h.text}` : h.text.split("\n")[0]!),
          ...(h.title ? { body: h.text } : {}),
          ...(h.kind === "procedure" ? { harness: (h.tags ?? []).find((t) => t.startsWith("harness:"))?.slice(8) ?? "" } : {}),
          provenance: provenanceOf(h),
          reasons: (h.status_reason ?? "").split(",").filter(Boolean),
          created: h.recorded_at,
        }))
        .sort((a, b) => (a.state === b.state ? (a.created < b.created ? -1 : a.created > b.created ? 1 : 0) : a.state === "pending" ? -1 : 1));
    },
    async approve(id, o = {}) {
      needsLive("review.approve");
      if (mode === "frozen") throw new MemoryFrozenError("review.approve", await snapshotId());
      const ws = await engine();
      const h = await findReviewable(ws, id);
      const why = [`approved by ${o.by ?? "review"}`, ...(o.evidence ?? [])].join("; ");
      await ws.memory.review(h.id, true, { reason: why, now: clock() });
      return { id: h.id, kind: reviewKind(h), promoted: h.id };
    },
    async reject(id) {
      needsLive("review.reject");
      if (mode === "frozen") throw new MemoryFrozenError("review.reject", await snapshotId());
      const ws = await engine();
      const h = await findReviewable(ws, id);
      await ws.memory.review(h.id, false, { reason: "rejected in review", now: clock() });
      return { id: h.id, kind: reviewKind(h) };
    },
  };

  const emptyReport = (): ConsolidationReport => ({ deduped: 0, promoted: [], expired: [], stale: [], harmful: [], reanchored: [], pending: 0, quarantined: 0 });

  return {
    mode,
    harness,
    root,
    project,
    procedural,
    episodic,
    checks,
    facts,
    snapshot: snapshotId,
    consolidate: () =>
      write("consolidate", emptyReport(), async (ws) => {
        const r = await ws.memory.consolidate({ now: clock() });
        const stale = r.stale.length ? await ws.memory.get(r.stale) : [];
        const left = await ws.memory.list({ statuses: ["proposed", "quarantined"], limit: 10_000 });
        return {
          deduped: 0,
          promoted: r.promoted.map((id) => ({ proposal: id, note: id, reason: "independent_runs" as const })),
          expired: [...r.expired, ...r.unreviewed],
          stale: stale.map((h) => ({ id: h.id, anchors: h.stale_anchors ?? [] })),
          harmful: r.harmful,
          reanchored: r.reanchored,
          pending: left.filter((h) => h.status === "proposed").length,
          quarantined: left.filter((h) => h.status === "quarantined").length,
        };
      }),
    review,
    tools: (toolOpts) => (off ? [] : memoryTools(raw, toolOpts)),
    close: async () => {
      const p = wsP;
      wsP = undefined;
      if (p) await (await p.catch(() => undefined))?.close();
    },
  };
}
