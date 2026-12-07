import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const harnessDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const siteDir = path.resolve(harnessDir, "..");
export const defaultRepoRoot = path.resolve(siteDir, "..");

export function readJsonFile<T = unknown>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** Read JSON if the file exists; returns null when absent. Throws on invalid JSON. */
export function readJsonIfExists<T = unknown>(file: string): T | null {
  if (!existsSync(file)) return null;
  return readJsonFile<T>(file);
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Run `fn` over `items` with at most `n` in flight. Results keep input order. */
export async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Normalise a site path: no hash, no trailing slash (except root). Query is kept. */
export function normalisePath(u: URL): string {
  let p = u.pathname;
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p + u.search;
}

/** Minimal glob for page paths: `*` matches one segment, `**` any number. */
export function matchPath(pattern: string, p: string): boolean {
  const src = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:/.*)?");
  return new RegExp(`^${src}$`).test(p);
}

export function slug(p: string): string {
  return p === "/" ? "home" : p.replace(/^\//, "").replace(/[^\w.-]+/g, "_");
}

export function truncate(s: string, n = 120): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

export function ms(start: number): number {
  return Math.round(performance.now() - start);
}
