/** Project notes: `.harnesskit/memory/notes/<id>.md` (doc 16 §3.6). */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Bm25Index } from "./bm25.ts";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { fileSha, ID_RE, safeRelPath } from "./paths.ts";
import type { Anchor, Note, NoteHit, Provenance } from "./types.ts";

export const INDEX_MAX_LINES = 200;
const HOOK_CHARS = 120;

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : v === undefined || v === null ? d : String(v));
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => str(x)).filter((x) => x !== "") : typeof v === "string" && v ? [v] : []);

function firstLine(body: string): string {
  for (const line of body.split("\n")) {
    const t = line.replace(/^#+\s*/, "").trim();
    if (t) return t;
  }
  return "";
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function anchorsOf(v: unknown): Anchor[] {
  if (!Array.isArray(v)) return [];
  const out: Anchor[] = [];
  for (const a of v) {
    if (a && typeof a === "object" && typeof (a as Anchor).path === "string") {
      out.push({ path: (a as Anchor).path, sha256: str((a as Anchor).sha256) });
    }
  }
  return out;
}

/** Anchor paths whose current content no longer matches the recorded hash. */
export function staleAnchors(root: string, anchors: Anchor[]): string[] {
  const out: string[] = [];
  for (const a of anchors) {
    const rel = safeRelPath(a.path);
    if (!rel || fileSha(root, rel) !== a.sha256) out.push(a.path);
  }
  return out;
}

export function parseNote(root: string, id: string, text: string): Note {
  const { data, body } = parseFrontmatter(text);
  const anchors = anchorsOf(data["anchors"]);
  const stale = staleAnchors(root, anchors);
  const trimmed = body.replace(/\s+$/, "");
  return {
    id,
    title: str(data["title"], id) || id,
    hook: oneLine(str(data["hook"]) || firstLine(trimmed), HOOK_CHARS),
    tags: strList(data["tags"]),
    provenance: Array.isArray(data["provenance"]) ? (data["provenance"] as Provenance[]) : [],
    anchors,
    created: str(data["created"]),
    updated: str(data["updated"]),
    body: trimmed,
    stale: stale.length > 0,
    stale_anchors: stale,
  };
}

/** Every note, sorted by id. Files whose name is not a valid id are ignored. */
export function loadNotes(root: string, dir: string): Note[] {
  if (!existsSync(dir)) return [];
  const out: Note[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".md")) continue;
    const id = f.slice(0, -3);
    if (!ID_RE.test(id)) continue;
    out.push(parseNote(root, id, readFileSync(join(dir, f), "utf8")));
  }
  return out;
}

export function readNote(root: string, dir: string, id: string): Note | undefined {
  if (typeof id !== "string" || !ID_RE.test(id)) return undefined;
  const p = join(dir, `${id}.md`);
  if (!existsSync(p)) return undefined;
  return parseNote(root, id, readFileSync(p, "utf8"));
}

export function renderIndex(notes: Note[]): string {
  const line = (n: Note) => `- [${n.id}] ${oneLine(n.title, HOOK_CHARS)}${n.hook ? ` — ${n.hook}` : ""}${n.stale ? " (stale)" : ""}`;
  if (notes.length <= INDEX_MAX_LINES) return notes.map(line).join("\n");
  const shown = notes.slice(0, INDEX_MAX_LINES - 1).map(line);
  shown.push(`- … ${notes.length - shown.length} more notes (use memory_search)`);
  return shown.join("\n");
}

export function searchNotes(notes: Note[], q: string, k: number): NoteHit[] {
  const idx = new Bm25Index();
  const byId = new Map<string, Note>();
  for (const n of notes) {
    byId.set(n.id, n);
    // Title twice: a title match says more than a body match.
    idx.add(n.id, `${n.title}\n${n.title}\n${n.tags.join(" ")}\n${n.body}`);
  }
  return idx.search(q, k).map(({ id, score }) => {
    const n = byId.get(id)!;
    return { id, title: n.title, hook: n.hook, tags: n.tags, score, stale: n.stale };
  });
}

export function serializeNote(n: Omit<Note, "stale" | "stale_anchors">): string {
  return serializeFrontmatter(
    {
      id: n.id,
      title: n.title,
      hook: n.hook || undefined,
      tags: n.tags,
      provenance: n.provenance,
      anchors: n.anchors,
      created: n.created,
      updated: n.updated,
    },
    n.body,
  );
}
