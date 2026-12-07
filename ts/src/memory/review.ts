/**
 * Human review of memory proposals (`harnesskit memory review | approve | reject`).
 * Pending proposals wait for consolidation; quarantined ones wait for a person.
 * Approving writes the item as `source: "human"`, whatever the gate said, so
 * the person reviewing is the trust anchor; rejecting deletes the proposal file.
 */
import { promote } from "./consolidate.ts";
import type { MemoryPaths } from "./paths.ts";
import { applyDelta, playbookPath } from "./playbook.ts";
import { deleteProposal, loadProposals, type Proposal } from "./proposals.ts";
import type { BulletDelta, Provenance } from "./types.ts";

export type ReviewItem = {
  id: string;
  kind: "note" | "bullet";
  /** `pending`: waits for consolidation (or a human). `quarantined`: the write gate held it; only a human can promote it. */
  state: "pending" | "quarantined";
  /** Note title, or `<op> · <phase>: <text>` for a bullet delta. */
  title: string;
  /** Note body (bullets carry their text in the title). */
  body?: string;
  /** The playbook a bullet delta belongs to. */
  harness?: string;
  provenance: Provenance[];
  /** The write gate's reasons (`untrusted`, injection findings, …). */
  reasons: string[];
  created: string;
};

export type ReviewApproval = { id: string; kind: "note" | "bullet"; /** Note id or bullet id it became. */ promoted: string };
export type ReviewRejection = { id: string; kind: "note" | "bullet" };
export type ApproveOptions = { /** Who approved, recorded as the human provenance's run_id. Default "review". */ by?: string; evidence?: string[] };

export type MemoryReview = {
  /** Pending, then quarantined, oldest first. */
  list(): ReviewItem[];
  /** Promote a proposal (exact id or unique prefix) as `source: "human"`. */
  approve(id: string, opts?: ApproveOptions): ReviewApproval;
  /** Delete a proposal (exact id or unique prefix). */
  reject(id: string): ReviewRejection;
};

function bulletTitle(d: BulletDelta): string {
  switch (d.op) {
    case "add":
      return `add · ${d.phase}: ${d.text}`;
    case "update":
      return `update ${d.id}: ${d.text}`;
    default:
      return `${d.op} ${d.id}`;
  }
}

type Located = { p: Proposal; dir: string; state: ReviewItem["state"] };

function all(paths: MemoryPaths): Located[] {
  return [
    ...loadProposals(paths.proposals).map((p) => ({ p, dir: paths.proposals, state: "pending" as const })),
    ...loadProposals(paths.quarantine).map((p) => ({ p, dir: paths.quarantine, state: "quarantined" as const })),
  ];
}

function find(paths: MemoryPaths, id: string): Located {
  const items = all(paths);
  const exact = items.find((x) => x.p.id === id);
  if (exact) return exact;
  const hits = id ? items.filter((x) => x.p.id.startsWith(id)) : [];
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) throw new Error(`memory proposal id "${id}" is ambiguous: ${hits.map((h) => h.p.id).join(", ")}`);
  throw new Error(`no memory proposal "${id}"`);
}

export function toItem({ p, state }: Located): ReviewItem {
  const base = { id: p.id, kind: p.kind, state, provenance: p.provenance, reasons: p.reasons, created: p.created };
  return p.kind === "note" ? { ...base, title: p.note.title, body: p.note.body } : { ...base, title: bulletTitle(p.delta), harness: p.harness };
}

export function memoryReview(paths: MemoryPaths, now: () => string, write: <T>(op: string, fn: () => T) => T, off: boolean): MemoryReview {
  return {
    list: () => (off ? [] : all(paths).sort((a, b) => (a.state === b.state ? (a.p.created < b.p.created ? -1 : a.p.created > b.p.created ? 1 : a.p.id < b.p.id ? -1 : 1) : a.state === "pending" ? -1 : 1)).map(toItem)),
    approve: (id, opts = {}) =>
      write("review.approve", () => {
        const { p, dir } = find(paths, id);
        const ts = now();
        const human: Provenance = { run_id: opts.by ?? "review", source: "human", evidence: [p.id, ...(opts.evidence ?? [])], ts };
        let promoted: string;
        if (p.kind === "note") {
          promoted = promote(paths, p, ts, human);
        } else {
          const r = applyDelta(playbookPath(paths.playbooks, p.harness), p.delta, human, ts);
          if (!r.applied && !r.reasons.includes("duplicate")) throw new Error(`cannot apply bullet proposal ${p.id}: ${r.reasons.join(", ")}`);
          promoted = r.id;
        }
        deleteProposal(dir, p.id);
        return { id: p.id, kind: p.kind, promoted };
      }),
    reject: (id) =>
      write("review.reject", () => {
        const { p, dir } = find(paths, id);
        deleteProposal(dir, p.id);
        return { id: p.id, kind: p.kind };
      }),
  };
}
