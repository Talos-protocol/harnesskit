/**
 * Proposals: the only way agents write memory. A proposal is a JSON file in
 * `.harnesskit/memory/proposals/` (or `proposals/quarantine/`), named by a hash of
 * its content and run id so proposing the same thing twice, e.g. on replay, is a
 * no-op. `consolidate()` later promotes or drops them.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gateNote } from "./gate.ts";
import { fileSha, type MemoryPaths, safeRelPath, sha256, writeAtomic } from "./paths.ts";
import type { Anchor, BulletDelta, GateOptions, GateVerdict, NoteDraft, ProposalResult, Provenance } from "./types.ts";

export type NoteProposal = {
  v: 1;
  id: string;
  kind: "note";
  fingerprint: string;
  note: { title: string; body: string; tags: string[]; anchors: Anchor[]; hook?: string };
  provenance: Provenance[];
  created: string;
  reasons: string[];
};

export type BulletProposal = {
  v: 1;
  id: string;
  kind: "bullet";
  harness: string;
  delta: BulletDelta;
  provenance: Provenance[];
  created: string;
  reasons: string[];
};

export type Proposal = NoteProposal | BulletProposal;

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** Identity of a note's content, independent of who proposed it. */
export function noteFingerprint(note: { title: string; body: string }): string {
  return sha256(`${norm(note.title)}\n${norm(note.body)}`);
}

function resolveAnchors(root: string, anchors: Array<string | Anchor>): { anchors: Anchor[]; problems: string[] } {
  const out: Anchor[] = [];
  const problems = new Set<string>();
  for (const a of anchors) {
    const rel = safeRelPath(typeof a === "string" ? a : a?.path);
    if (!rel) {
      problems.add("anchor.path");
      continue;
    }
    const hash = typeof a === "string" || !a.sha256 ? fileSha(root, rel) : a.sha256;
    if (!hash) {
      problems.add("anchor.missing");
      continue;
    }
    out.push({ path: rel, sha256: hash });
  }
  return { anchors: out, problems: [...problems] };
}

function provWithTs(p: Provenance, now: string): Provenance {
  return { ...p, ts: p.ts || now };
}

function persist(paths: MemoryPaths, p: Proposal, quarantined: boolean): void {
  const dir = quarantined ? paths.quarantine : paths.proposals;
  const file = join(dir, `${p.id}.json`);
  if (existsSync(file)) return;
  writeAtomic(file, `${JSON.stringify(p, null, 2)}\n`);
}

function result(v: GateVerdict, id: string): ProposalResult {
  return { status: v.status === "accept" ? "proposed" : v.status === "quarantine" ? "quarantined" : "rejected", id: v.status === "reject" ? undefined : id, reasons: v.reasons };
}

export function proposeNote(paths: MemoryPaths, draft: NoteDraft, prov: Provenance, gate: GateOptions, now: string): ProposalResult {
  let v = gateNote(draft, prov, gate);
  const { anchors, problems } = resolveAnchors(paths.root, Array.isArray(draft.anchors) ? draft.anchors : []);
  if (problems.length > 0) v = { status: "reject", reasons: [...v.reasons, ...problems] };
  if (v.status === "reject") return { status: "rejected", reasons: v.reasons };
  const note = {
    title: draft.title.trim(),
    body: draft.body.trim(),
    tags: [...new Set((draft.tags ?? []).map((t) => t.trim()).filter(Boolean))],
    anchors,
    ...(draft.hook ? { hook: draft.hook.trim() } : {}),
  };
  const fingerprint = noteFingerprint(note);
  const id = `p-${sha256(`${fingerprint}\n${prov.run_id}`).slice(0, 16)}`;
  const proposal: NoteProposal = { v: 1, id, kind: "note", fingerprint, note, provenance: [provWithTs(prov, now)], created: now, reasons: v.reasons };
  persist(paths, proposal, v.status === "quarantine");
  return result(v, id);
}

/** Bullet deltas are applied directly when accepted; only quarantined ones become proposal files. */
export function quarantineBullet(paths: MemoryPaths, harness: string, delta: BulletDelta, prov: Provenance, v: GateVerdict, now: string): ProposalResult {
  const id = `q-${sha256(JSON.stringify([harness, delta, prov.run_id])).slice(0, 16)}`;
  persist(paths, { v: 1, id, kind: "bullet", harness, delta, provenance: [provWithTs(prov, now)], created: now, reasons: v.reasons }, true);
  return result(v, id);
}

export function loadProposals(dir: string): Proposal[] {
  if (!existsSync(dir)) return [];
  const out: Proposal[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".json")) continue;
    try {
      const p = JSON.parse(readFileSync(join(dir, f), "utf8")) as Proposal;
      if (p && p.v === 1 && typeof p.id === "string" && `${p.id}.json` === f) out.push(p);
    } catch {
      // A corrupt proposal is left for a human; consolidation skips it.
    }
  }
  return out;
}

export function writeProposal(dir: string, p: Proposal): void {
  writeAtomic(join(dir, `${p.id}.json`), `${JSON.stringify(p, null, 2)}\n`);
}

export function deleteProposal(dir: string, id: string): void {
  rmSync(join(dir, `${id}.json`), { force: true });
}
