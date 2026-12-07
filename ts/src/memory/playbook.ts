/**
 * Procedural playbooks, ACE-style (doc 16 §3.6): `.harnesskit/memory/playbooks/<harness>.jsonl`
 * is an append-only log of bullet deltas. Bullets are the fold of that log; the
 * file is never rewritten, so a bad update cannot collapse the whole playbook and
 * every change is a one-line diff in review.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalize } from "../core/jcs.ts";
import { ID_RE, sha256 } from "./paths.ts";
import type { Bullet, BulletDelta, Provenance } from "./types.ts";

export type DeltaRecord = {
  v: 1;
  delta_id: string;
  op: BulletDelta["op"];
  id: string;
  phase?: string;
  text?: string;
  run_id: string;
  source: Provenance["source"];
  evidence: string[];
  ts: string;
};

export type FoldedBullet = Bullet & { last_seq: number };

export function playbookPath(dir: string, harness: string): string {
  return join(dir, `${harness.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
}

export function readDeltas(file: string): DeltaRecord[] {
  if (!existsSync(file)) return [];
  const out: DeltaRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const d = JSON.parse(line) as DeltaRecord;
      if (d && d.v === 1 && typeof d.id === "string" && typeof d.op === "string") out.push(d);
    } catch {
      // A torn or hand-mangled line is skipped; the rest of the log still folds.
    }
  }
  return out;
}

export function fold(deltas: DeltaRecord[]): Map<string, FoldedBullet> {
  const bullets = new Map<string, FoldedBullet>();
  const seen = new Set<string>();
  deltas.forEach((d, seq) => {
    if (seen.has(d.delta_id)) return;
    seen.add(d.delta_id);
    const b = bullets.get(d.id);
    switch (d.op) {
      case "add":
        if (!b && d.phase && d.text) {
          bullets.set(d.id, { id: d.id, phase: d.phase, text: d.text, helpful: 0, harmful: 0, created_from: d.run_id, last_seq: seq });
        }
        return;
      case "update":
        if (b && d.text) Object.assign(b, { text: d.text, last_seq: seq });
        return;
      case "tag_helpful":
        if (b) Object.assign(b, { helpful: b.helpful + 1, last_seq: seq });
        return;
      case "tag_harmful":
        if (b) Object.assign(b, { harmful: b.harmful + 1, last_seq: seq });
        return;
      case "remove":
        bullets.delete(d.id);
        return;
    }
  });
  return bullets;
}

/** helpful − harmful, then most recently touched, then id. */
export function rank(bullets: Iterable<FoldedBullet>, phase: string, k: number): Bullet[] {
  return [...bullets]
    .filter((b) => b.phase === phase || b.phase === "*")
    .sort((a, b) => b.helpful - b.harmful - (a.helpful - a.harmful) || b.last_seq - a.last_seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, Math.max(0, k))
    .map(({ id, phase: p, text, helpful, harmful, created_from }) => ({ id, phase: p, text, helpful, harmful, created_from }));
}

export function bulletId(delta: BulletDelta): string {
  if (delta.op !== "add") return delta.id;
  return delta.id ?? `b-${sha256(`${delta.phase.trim()}\n${delta.text.trim()}`).slice(0, 10)}`;
}

/**
 * Validate a gated delta against the current fold and append it.
 * Returns the bullet id, or the reasons it cannot apply.
 */
export function applyDelta(file: string, delta: BulletDelta, prov: Provenance, now: string): { id: string; reasons: string[]; applied: boolean } {
  const id = bulletId(delta);
  if (!ID_RE.test(id)) return { id, reasons: ["bullet.id"], applied: false };
  const deltas = readDeltas(file);
  const current = fold(deltas);
  if (delta.op !== "add" && !current.has(id)) return { id, reasons: ["bullet.unknown"], applied: false };
  const body = {
    op: delta.op,
    id,
    ...(delta.op === "add" ? { phase: delta.phase.trim() } : {}),
    ...(delta.op === "add" || delta.op === "update" ? { text: delta.text.trim() } : {}),
  };
  const delta_id = `d-${sha256(canonicalize({ ...body, run_id: prov.run_id })).slice(0, 16)}`;
  // Same delta from the same run (e.g. re-executed on replay), or re-adding a live bullet.
  if (deltas.some((d) => d.delta_id === delta_id) || (delta.op === "add" && current.has(id))) return { id, reasons: ["duplicate"], applied: false };
  const rec: DeltaRecord = { v: 1, delta_id, ...body, run_id: prov.run_id, source: prov.source, evidence: prov.evidence, ts: prov.ts || now };
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(rec)}\n`);
  return { id, reasons: [], applied: true };
}
