import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

export type MemoryPaths = {
  root: string;
  memory: string;
  notes: string;
  proposals: string;
  quarantine: string;
  playbooks: string;
  db: string;
  episodesFallback: string;
};

export function memoryPaths(root: string): MemoryPaths {
  const memory = join(root, ".harnesskit", "memory");
  return {
    root,
    memory,
    notes: join(memory, "notes"),
    proposals: join(memory, "proposals"),
    quarantine: join(memory, "proposals", "quarantine"),
    playbooks: join(memory, "playbooks"),
    db: join(root, ".harness", "memory.db"),
    episodesFallback: join(root, ".harness", "memory-episodes.json"),
  };
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** A repo-relative path that stays inside the repo, normalised to `/` separators; else undefined. */
export function safeRelPath(p: string): string | undefined {
  if (typeof p !== "string" || p.trim() === "" || isAbsolute(p) || p.includes("\0")) return undefined;
  const n = normalize(p).split(sep).join("/");
  if (n === ".." || n.startsWith("../") || n === ".") return undefined;
  return n;
}

/** sha256 of a repo file, or undefined when it is missing. */
export function fileSha(root: string, rel: string): string | undefined {
  const p = join(root, rel);
  if (!existsSync(p)) return undefined;
  try {
    return sha256(readFileSync(p));
  } catch {
    return undefined;
  }
}

/** Ids are slugs: they double as file names, so nothing path-like gets through. */
export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export function slugify(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return s || `note-${sha256(title).slice(0, 8)}`;
}

/** Write via a temp file and rename, so readers never see a half-written file. */
export function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}
