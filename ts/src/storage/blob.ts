import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Content-addressed blob store (design doc 16 §3.4).
 *
 * A blob's ref is `sha256:<hex>` of its bytes; it lives at
 * `<root>/sha256/<first 2 hex>/<remaining 62 hex>`. Writes are atomic
 * (temp file in the target directory, fsync, rename, fsync the directory),
 * so a reader never sees a partial blob, and putting content that is already
 * stored does nothing. Content addressing makes `put` safe to repeat inside a
 * durable activity: a replayed run gets the same ref for the same bytes.
 */

export type BlobRef = string;

const REF = /^sha256:([0-9a-f]{64})$/;

export function isBlobRef(ref: unknown): ref is BlobRef {
  return typeof ref === "string" && REF.test(ref);
}

export function blobRefOf(data: string | Uint8Array): BlobRef {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

export class BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** Store `data` (strings as UTF-8) and return its ref. A no-op when the blob exists. */
  put(data: string | Uint8Array): BlobRef {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const ref = blobRefOf(bytes);
    const path = this.pathOf(ref);
    if (existsSync(path)) return ref;
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      const fd = openSync(tmp, "wx");
      try {
        let off = 0;
        while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    fsyncDir(dir);
    return ref;
  }

  /** The blob's bytes, or `undefined` when the ref is malformed or not stored. Throws if the bytes do not match the ref. */
  get(ref: BlobRef): Uint8Array | undefined {
    if (!this.has(ref)) return undefined;
    const bytes = new Uint8Array(readFileSync(this.pathOf(ref)));
    if (blobRefOf(bytes) !== ref) throw new Error(`blob ${ref} is corrupt: its content no longer matches its hash`);
    return bytes;
  }

  /** `get`, decoded as UTF-8. */
  getText(ref: BlobRef): string | undefined {
    const bytes = this.get(ref);
    return bytes && new TextDecoder().decode(bytes);
  }

  has(ref: BlobRef): boolean {
    return isBlobRef(ref) && existsSync(this.pathOf(ref));
  }

  /** Where the blob for `ref` lives. Throws for a malformed ref, so no path escapes the root. */
  pathOf(ref: BlobRef): string {
    const m = REF.exec(ref);
    if (!m) throw new Error(`not a blob ref: ${JSON.stringify(ref)} (expected "sha256:<64 hex>")`);
    const hex = m[1]!;
    return join(this.root, "sha256", hex.slice(0, 2), hex.slice(2));
  }
}

/** Make the rename durable. Best effort: some platforms cannot open or fsync a directory. */
function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // not supported here (e.g. Windows); the rename itself is still atomic
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
