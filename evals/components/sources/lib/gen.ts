/**
 * Shared helpers for the deterministic test-split generators under
 * evals/components/sources/. No dependencies; Node >= 22.18 runs these files directly.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export const COMPONENTS = join(REPO_ROOT, "evals", "components");

/** mulberry32: small, fast, deterministic PRNG. */
export function rng(seed: number | string): () => number {
  let a = typeof seed === "number" ? seed >>> 0 : parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

export function int(r: () => number, lo: number, hi: number): number {
  return lo + Math.floor(r() * (hi - lo + 1));
}

export function shuffle<T>(r: () => number, xs: readonly T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Write a fixture with a stable layout (2-space JSON, trailing newline) and return its sha256. */
export function writeFixture(path: string, data: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(data, null, 2) + "\n";
  writeFileSync(path, text);
  return createHash("sha256").update(text).digest("hex");
}
