/**
 * Checks backed by the context engine (doc 22 §4): precise, deterministic answers a gate can use
 * instead of guessing from text.
 *
 * - `resolveLocation`: a location the model typed that is not a file (a module path, a symbol, a
 *   path missing its prefix) is resolved to the one file it means, or reported as ambiguous.
 * - `unitsAtFrames`: which functions a traceback runs through, so a failure can be placed in a test,
 *   a fixture, or the changed code.
 * - `changedUnits` / `testReach`: which units a diff touches, and whether the tests reach them.
 *
 * The engine is optional: every function returns `undefined` when it is unavailable, and the gate
 * then judges as it did without it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { UnitHit, Workspace } from "../engine/index.ts";
import { codeWorkspace } from "../tools/code-context.ts";
import type { Frame } from "./failures.ts";

async function engine(root: string): Promise<Workspace | undefined> {
  if (!existsSync(root)) return undefined;
  try {
    return await codeWorkspace(root);
  } catch {
    return undefined;
  }
}

export type Resolution = { from: string; to: string; via: "suffix" | "module" | "symbol" };
export type ResolveResult = { resolved?: Resolution; candidates: string[] };

const stripLines = (l: string) => l.trim().replace(/#L\d+(-L?\d+)?$/, "").replace(/(:\d+)+(-\d+)?$/, "");

/**
 * The repository file a location means. Tried in order, each must give exactly one file:
 * a path suffix (`models/base.py` → `django/db/models/base.py`), a dotted module
 * (`django.db.models.base` → `django/db/models/base.py`), a symbol (`Model.save`, `QuerySet`).
 * `exists` is the sandbox's own check, so a resolved path is one the gate would accept.
 */
export async function resolveLocation(root: string, location: string, exists: (path: string) => boolean): Promise<ResolveResult | undefined> {
  const ws = await engine(root);
  if (!ws) return undefined;
  const raw = stripLines(location);
  const tail = location.trim().slice(raw.length);
  const name = raw.replace(/^\.?\//, "").replace(/\/+$/, "");
  if (!name) return { candidates: [] };
  const keep = (p: string) => !p.split("/").includes("..") && exists(p);
  const one = (paths: string[], via: Resolution["via"]): ResolveResult | null => {
    const uniq = [...new Set(paths)].filter(keep);
    if (uniq.length === 1) return { resolved: { from: location, to: `${uniq[0]}${tail}`, via }, candidates: uniq };
    return uniq.length > 1 ? { candidates: uniq.slice(0, 5) } : null;
  };
  try {
    const base = name.split("/").pop()!;
    const stem = base.replace(/\.[^.]+$/, "");
    // 1. A path suffix: ask the engine for files named like it.
    if (name.includes("/") || /\.\w+$/.test(name)) {
      const hits = await ws.code.locate(stem || base, { maxFiles: 50, maxUnits: 0 });
      const r = one(
        hits.files.map((f) => f.path).filter((p) => p === name || p.endsWith(`/${name}`)),
        "suffix",
      );
      if (r) return r;
    }
    // 2. A dotted module path.
    if (/^[A-Za-z_][\w]*(\.[A-Za-z_]\w*)+$/.test(name)) {
      const parts = name.split(".");
      for (let n = parts.length; n >= 1; n--) {
        const mod = parts.slice(0, n).join("/");
        const r = one([`${mod}.py`, `${mod}/__init__.py`, `${mod}.ts`, `${mod}.js`, `${mod}.go`, `${mod}.rs`], "module");
        if (r?.resolved) return r;
      }
    }
    // 3. A symbol: the last one or two dotted parts.
    const sym = name.split(/[./:]+/).filter(Boolean);
    const query = sym.slice(-2).join(".");
    if (/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(query)) {
      const units = await ws.code.symbol(query, { limit: 10 });
      const r = one(units.map((u) => u.path), "symbol");
      if (r) return r;
      if (sym.length > 1) {
        const r2 = one((await ws.code.symbol(sym.at(-1)!, { limit: 10 })).map((u) => u.path), "symbol");
        if (r2) return r2;
      }
    }
  } catch {
    return undefined;
  }
  return { candidates: [] };
}

/** The unit (function, method, class) each frame runs in; frames outside indexed code are skipped. */
export async function unitsAtFrames(root: string, frames: Frame[]): Promise<Array<Frame & { unit?: UnitHit }> | undefined> {
  const ws = await engine(root);
  if (!ws) return undefined;
  const out: Array<Frame & { unit?: UnitHit }> = [];
  for (const f of frames) {
    if (!existsSync(join(root, f.path))) {
      out.push(f);
      continue;
    }
    try {
      const units = await ws.code.unitsAt(f.path, [[f.line, f.line]]);
      // The innermost (smallest) unit containing the line.
      const u = units.sort((a, b) => a.end_line - a.start_line - (b.end_line - b.start_line))[0];
      out.push(u ? { ...f, unit: u } : f);
    } catch {
      out.push(f);
    }
  }
  return out;
}

/** Line ranges per file from `git diff -U0` output. */
export function diffRanges(diff: string): Map<string, Array<[number, number]>> {
  const out = new Map<string, Array<[number, number]>>();
  let file: string | null = null;
  for (const line of diff.split("\n")) {
    const f = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (f) {
      file = f[1] === "/dev/null" ? null : f[1]!;
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && file) {
      const start = Number(h[1]);
      const n = h[2] === undefined ? 1 : Number(h[2]);
      const ranges = out.get(file) ?? [];
      ranges.push([start, Math.max(start, start + n - 1)]);
      out.set(file, ranges);
    }
  }
  return out;
}

/** Units a diff touches (non-test files only, per `isTest`). Undefined without the engine. */
export async function changedUnits(root: string, diff: string, isTest: (p: string) => boolean): Promise<UnitHit[] | undefined> {
  const ws = await engine(root);
  if (!ws) return undefined;
  try {
    await ws.code.refresh();
    const out = new Map<string, UnitHit>();
    for (const [path, ranges] of diffRanges(diff)) {
      if (isTest(path) || !existsSync(join(root, path))) continue;
      const units = await ws.code.unitsAt(path, ranges);
      // Prefer functions and methods; a module or class unit alone stands for top-level changes.
      const fine = units.filter((u) => u.kind === "function" || u.kind === "method");
      for (const u of fine.length ? fine : units) out.set(u.id, u);
    }
    return [...out.values()];
  } catch {
    return undefined;
  }
}

export type Reach = { changed: string[]; reached: string[]; unreached: string[] };

/**
 * Do the tests reach the changed units? A unit is reached when a test file calls or imports it
 * (the engine's graph, two hops in) or names it (the unit's short name appears in a test's text).
 */
export async function testReach(root: string, changed: UnitHit[], tests: Record<string, string>): Promise<Reach | undefined> {
  const ws = await engine(root);
  if (!ws) return undefined;
  const testPaths = new Set(Object.keys(tests).map((p) => p.replace(/^\.\//, "")));
  const text = Object.values(tests).join("\n");
  const reached: string[] = [];
  const unreached: string[] = [];
  for (const u of changed) {
    const short = u.qualname.split(".").pop() ?? u.qualname;
    let hit = short.length > 2 && new RegExp(`\\b${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text);
    if (!hit) {
      try {
        const callers = await ws.code.expand(u.id, { direction: "in", edges: ["calls", "imports"], hops: 2, limit: 50 });
        hit = callers.some((c) => testPaths.has(c.unit.path));
      } catch {
        // unknown unit after an edit: fall back to the lexical answer
      }
    }
    (hit ? reached : unreached).push(u.id);
  }
  return { changed: changed.map((u) => u.id), reached, unreached };
}
