import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { findImports, isRelative, packageName, resolveRelative } from "./imports.ts";
import { ITEM_STATUSES, ITEM_TYPES, splitDependency, type RegistryIndex, type RegistryItem } from "./registry.ts";

/**
 * Registry validation and build (cli/scripts/build-registry.ts).
 *
 * Checks, per source registry:
 *  - registry.json and every items/<name>.json parse and have the right shape;
 *    the index and the manifests agree;
 *  - every file exists under sourceRoot; no file is owned by two items and no
 *    two files share a target;
 *  - every registryDependency exists and the dependency graph has no cycles;
 *  - every relative import of every file resolves to a file in the item's own
 *    closure (itself plus transitive registryDependencies), so a copied item
 *    always compiles; every npm import is declared in the closure's
 *    dependencies, and node: imports need @types/node in its devDependencies.
 */
export type Issue = { item: string; message: string };
export type Validation = { index: RegistryIndex | undefined; items: Map<string, RegistryItem>; issues: Issue[]; sourceRoot: string };

const NAME = /^[a-z][a-z0-9-]*$/;

function readJson(path: string, issues: Issue[], item: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    issues.push({ item, message: `${basename(path)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` });
    return undefined;
  }
}

export function validateRegistry(dir: string): Validation {
  const issues: Issue[] = [];
  const items = new Map<string, RegistryItem>();
  const indexPath = join(dir, "registry.json");
  if (!existsSync(indexPath)) return { index: undefined, items, issues: [{ item: "registry", message: `missing ${indexPath}` }], sourceRoot: dir };
  const index = readJson(indexPath, issues, "registry") as RegistryIndex | undefined;
  if (!index) return { index, items, issues, sourceRoot: dir };
  if (index.schemaVersion !== 1) issues.push({ item: "registry", message: "schemaVersion must be 1" });
  if (typeof index.sourceRoot !== "string") issues.push({ item: "registry", message: "a source registry needs sourceRoot (the directory files[].path is relative to)" });
  const sourceRoot = resolve(dir, index.sourceRoot ?? ".");
  if (!existsSync(sourceRoot)) issues.push({ item: "registry", message: `sourceRoot ${index.sourceRoot} does not exist` });

  // Manifests
  const itemsDir = join(dir, "items");
  const onDisk = existsSync(itemsDir) ? readdirSync(itemsDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort() : [];
  const listed = (index.items ?? []).map((i) => i.name);
  for (const n of listed) if (!onDisk.includes(n)) issues.push({ item: n, message: `listed in registry.json but items/${n}.json is missing` });
  for (const n of onDisk) if (!listed.includes(n)) issues.push({ item: n, message: `items/${n}.json is not listed in registry.json` });
  if (new Set(listed).size !== listed.length) issues.push({ item: "registry", message: "registry.json lists an item twice" });

  for (const name of onDisk) {
    const raw = readJson(join(itemsDir, `${name}.json`), issues, name) as RegistryItem | undefined;
    if (!raw) continue;
    const it: RegistryItem = { ...raw, dependencies: raw.dependencies ?? [], devDependencies: raw.devDependencies ?? [], registryDependencies: raw.registryDependencies ?? [] };
    if (it.name !== name) issues.push({ item: name, message: `name "${it.name}" does not match its file name` });
    if (!NAME.test(name)) issues.push({ item: name, message: "name must be kebab-case" });
    if (!ITEM_TYPES.includes(it.type)) issues.push({ item: name, message: `type must be one of ${ITEM_TYPES.join(", ")}` });
    if (!ITEM_STATUSES.includes(it.status)) issues.push({ item: name, message: `status must be one of ${ITEM_STATUSES.join(", ")}` });
    for (const k of ["title", "description"] as const) if (typeof it[k] !== "string" || !it[k].trim()) issues.push({ item: name, message: `${k} is required` });
    if (!Array.isArray(it.files) || it.files.length === 0) issues.push({ item: name, message: "files must list at least one file" });
    const entry = index.items?.find((i) => i.name === name);
    if (entry) {
      for (const k of ["type", "title", "description", "status"] as const) {
        if (entry[k] !== it[k]) issues.push({ item: name, message: `registry.json ${k} differs from the manifest` });
      }
    }
    items.set(name, it);
  }

  // Files
  const owner = new Map<string, string>();
  const targetOwner = new Map<string, string>();
  for (const it of items.values()) {
    for (const f of it.files ?? []) {
      if (typeof f.path !== "string" || typeof f.target !== "string") {
        issues.push({ item: it.name, message: "every file needs a path and a target" });
        continue;
      }
      if (f.target.startsWith("/") || f.target.split("/").includes("..")) issues.push({ item: it.name, message: `target ${f.target} must stay inside the install dir` });
      if (!existsSync(join(sourceRoot, f.path))) issues.push({ item: it.name, message: `file ${f.path} does not exist under ${index.sourceRoot}` });
      const o = owner.get(f.path);
      if (o && o !== it.name) issues.push({ item: it.name, message: `file ${f.path} is also owned by ${o}` });
      owner.set(f.path, it.name);
      const t = targetOwner.get(f.target);
      if (t && t !== it.name) issues.push({ item: it.name, message: `target ${f.target} collides with ${t}` });
      targetOwner.set(f.target, it.name);
    }
  }

  // Graph
  for (const it of items.values()) {
    for (const d of it.registryDependencies) if (!items.has(d)) issues.push({ item: it.name, message: `registryDependency "${d}" does not exist` });
  }
  const cycles = findCycles(items);
  for (const c of cycles) issues.push({ item: c[0]!, message: `dependency cycle: ${c.join(" → ")}` });

  // Import closure (only meaningful on an acyclic graph)
  if (cycles.length === 0) {
    for (const it of items.values()) {
      const closure = closureOf(it.name, items);
      const files = new Set([...closure].flatMap((n) => (items.get(n)?.files ?? []).map((f) => f.path)));
      const npm = new Set([...closure].flatMap((n) => [...(items.get(n)?.dependencies ?? []), ...(items.get(n)?.devDependencies ?? [])]).map((d) => splitDependency(d).name));
      for (const f of it.files ?? []) {
        const abs = join(sourceRoot, f.path);
        if (!existsSync(abs)) continue;
        for (const ref of findImports(readFileSync(abs, "utf8"))) {
          if (isRelative(ref.specifier)) {
            const target = resolveRelative(f.path, ref.specifier);
            if (files.has(target)) continue;
            const o = owner.get(target);
            issues.push({
              item: it.name,
              message: o
                ? `${f.path} imports ${ref.specifier}, owned by "${o}", which is outside its closure (add "${o}" to registryDependencies)`
                : `${f.path} imports ${ref.specifier}, which no registry item provides`,
            });
          } else if (ref.specifier.startsWith("node:")) {
            if (!npm.has("@types/node")) issues.push({ item: it.name, message: `${f.path} imports ${ref.specifier} but its closure does not declare @types/node in devDependencies` });
          } else {
            const pkg = packageName(ref.specifier);
            if (pkg && !npm.has(pkg)) issues.push({ item: it.name, message: `${f.path} imports npm package ${pkg}, which is not in dependencies` });
          }
        }
      }
    }
  }
  return { index, items, issues, sourceRoot };
}

export function closureOf(name: string, items: Map<string, RegistryItem>): Set<string> {
  const seen = new Set<string>();
  const stack = [name];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const d of items.get(n)?.registryDependencies ?? []) stack.push(d);
  }
  return seen;
}

function findCycles(items: Map<string, RegistryItem>): string[][] {
  const state = new Map<string, 1 | 2>();
  const cycles: string[][] = [];
  const visit = (n: string, path: string[]) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) {
      cycles.push([...path.slice(path.indexOf(n)), n]);
      return;
    }
    state.set(n, 1);
    for (const d of items.get(n)?.registryDependencies ?? []) if (items.has(d)) visit(d, [...path, n]);
    state.set(n, 2);
  };
  for (const n of [...items.keys()].sort()) visit(n, []);
  return cycles;
}

/**
 * Emit a built registry: <out>/registry.json (no sourceRoot) and
 * <out>/<name>.json with every file's content inlined, ready to serve over HTTP.
 */
export function buildRegistry(v: Validation, outDir: string): string[] {
  if (!v.index) throw new Error("cannot build an invalid registry");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  const { sourceRoot: _drop, ...rest } = v.index;
  const index = { ...rest, $schema: undefined };
  writeFileSync(join(outDir, "registry.json"), `${JSON.stringify(index, null, 2)}\n`);
  written.push("registry.json");
  for (const it of [...v.items.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const built = {
      ...it,
      $schema: undefined,
      files: it.files.map((f) => ({ path: f.path, target: f.target, content: readFileSync(join(v.sourceRoot, f.path), "utf8") })),
    };
    writeFileSync(join(outDir, `${it.name}.json`), `${JSON.stringify(built, null, 2)}\n`);
    written.push(`${it.name}.json`);
  }
  return written;
}
