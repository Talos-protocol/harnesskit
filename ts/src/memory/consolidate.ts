/**
 * Offline consolidation, no model involved (doc 16 §3.6):
 * 1. dedupe pending note proposals by content fingerprint, merging provenance;
 * 2. promote a proposal to a note when ≥ 2 independent runs back it, or a human did;
 * 3. drop pending and quarantined proposals older than the TTL;
 * 4. report notes whose anchors went stale.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadNotes, parseNote, serializeNote } from "./notes.ts";
import { type MemoryPaths, slugify, writeAtomic } from "./paths.ts";
import { deleteProposal, loadProposals, type NoteProposal, type Proposal, writeProposal } from "./proposals.ts";
import type { ConsolidationReport, Provenance } from "./types.ts";

const provKey = (p: Provenance) => `${p.source}\u0000${p.run_id}`;

function mergeProvenance(...lists: Provenance[][]): Provenance[] {
  const out = new Map<string, Provenance>();
  for (const list of lists) for (const p of list) if (!out.has(provKey(p))) out.set(provKey(p), p);
  return [...out.values()];
}

const older = (a: Proposal, b: Proposal) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function promotionReason(p: NoteProposal): "human" | "independent_runs" | undefined {
  const trusted = p.provenance.filter((x) => !x.untrusted);
  if (trusted.some((x) => x.source === "human")) return "human";
  if (new Set(trusted.map((x) => x.run_id)).size >= 2) return "independent_runs";
  return undefined;
}

/** Write a note proposal into `notes/` (merging into an existing note of the same title); returns the note id. */
export function promote(paths: MemoryPaths, p: NoteProposal, now: string, stamp: Provenance = { run_id: "consolidation", source: "consolidation", evidence: [p.id], ts: now }): string {
  const id = slugify(p.note.title);
  const file = join(paths.notes, `${id}.md`);
  const existing = existsSync(file) ? parseNote(paths.root, id, readFileSync(file, "utf8")) : undefined;
  writeAtomic(
    file,
    serializeNote({
      id,
      title: p.note.title,
      hook: p.note.hook ?? "",
      tags: p.note.tags,
      anchors: p.note.anchors,
      body: p.note.body,
      provenance: mergeProvenance(
        (existing?.provenance ?? []).filter((x) => x.source !== "consolidation"),
        p.provenance,
        [stamp],
      ),
      created: existing?.created || now,
      updated: now,
    }),
  );
  return id;
}

export function consolidate(paths: MemoryPaths, now: string, ttlDays: number): ConsolidationReport {
  const report: ConsolidationReport = { deduped: 0, promoted: [], expired: [], stale: [], pending: 0, quarantined: 0 };

  // 1. Dedupe by fingerprint: the oldest proposal absorbs the provenance of the rest.
  const groups = new Map<string, NoteProposal[]>();
  const others: Proposal[] = [];
  for (const p of loadProposals(paths.proposals)) {
    if (p.kind !== "note") {
      others.push(p);
      continue;
    }
    const g = groups.get(p.fingerprint) ?? [];
    g.push(p);
    groups.set(p.fingerprint, g);
  }
  const survivors: Proposal[] = [...others];
  for (const group of groups.values()) {
    group.sort(older);
    const [keep, ...dupes] = group as [NoteProposal, ...NoteProposal[]];
    if (dupes.length > 0) {
      keep.provenance = mergeProvenance(keep.provenance, ...dupes.map((d) => d.provenance));
      writeProposal(paths.proposals, keep);
      for (const d of dupes) deleteProposal(paths.proposals, d.id);
      report.deduped += dupes.length;
    }
    // 2. Promote.
    const reason = promotionReason(keep);
    if (reason) {
      const note = promote(paths, keep, now);
      deleteProposal(paths.proposals, keep.id);
      report.promoted.push({ proposal: keep.id, note, reason });
    } else {
      survivors.push(keep);
    }
  }

  // 3. TTL, for pending and quarantined proposals alike.
  const cutoff = Date.parse(now) - ttlDays * 86_400_000;
  const expired = (p: Proposal) => {
    const t = Date.parse(p.created);
    return Number.isFinite(t) && t < cutoff;
  };
  for (const p of survivors) {
    if (expired(p)) {
      deleteProposal(paths.proposals, p.id);
      report.expired.push(p.id);
    } else {
      report.pending++;
    }
  }
  for (const p of loadProposals(paths.quarantine)) {
    if (expired(p)) {
      deleteProposal(paths.quarantine, p.id);
      report.expired.push(p.id);
    } else {
      report.quarantined++;
    }
  }
  report.expired.sort();
  report.promoted.sort((a, b) => (a.note < b.note ? -1 : a.note > b.note ? 1 : 0));

  // 4. Stale notes.
  for (const n of loadNotes(paths.root, paths.notes)) if (n.stale) report.stale.push({ id: n.id, anchors: n.stale_anchors });
  return report;
}
