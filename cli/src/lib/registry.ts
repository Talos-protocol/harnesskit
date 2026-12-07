import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { CliError, suggest, usageError } from "./errors.ts";
import { rewriteImports } from "./imports.ts";
import { cliRepoRoot, findRepoRoot, toPosix } from "./paths.ts";

/**
 * Registry access. A registry is either
 *  - a source registry: a directory with registry.json (+ `sourceRoot`) and
 *    items/<name>.json; file contents are read from `sourceRoot` (the repo's
 *    `registry/`, reading `ts/src`), or
 *  - a built registry: registry.json + <name>.json with inlined contents
 *    (`registry/r/`, produced by cli/scripts/build-registry.ts), served from
 *    disk or over http(s).
 */

export const ITEM_TYPES = ["harness", "primitive", "adapter", "tool", "runtime"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const ITEM_STATUSES = ["stable", "experimental"] as const;

export type RegistryFile = { path: string; target: string; content?: string };
export type RegistryItem = {
  name: string;
  type: ItemType;
  title: string;
  description: string;
  status: "stable" | "experimental";
  files: RegistryFile[];
  dependencies: string[];
  devDependencies: string[];
  registryDependencies: string[];
  docs?: string;
};
export type IndexEntry = Pick<RegistryItem, "name" | "type" | "title" | "description" | "status">;
export type RegistryIndex = { schemaVersion: 1; name: string; description?: string; sourceRoot?: string; items: IndexEntry[] };

/** An item with every file's content loaded. */
export type LoadedItem = RegistryItem & { files: Required<RegistryFile>[] };

export interface RegistrySource {
  readonly location: string;
  readonly kind: "path" | "url";
  index(): Promise<RegistryIndex>;
  item(name: string): Promise<LoadedItem>;
}

function parseJson<T>(text: string, where: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new CliError(`Registry file ${where} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, {
      hint: "Rebuild the registry with `node cli/scripts/build-registry.ts`, or point --registry elsewhere.",
      code: "registry_invalid",
    });
  }
}

function checkIndex(idx: RegistryIndex, where: string): RegistryIndex {
  if (idx.schemaVersion !== 1 || !Array.isArray(idx.items)) {
    throw new CliError(`${where} is not a HarnessKit registry index (schemaVersion 1).`, {
      hint: "A registry is a directory or URL whose registry.json lists items. See cli/README.md: Registry format.",
      code: "registry_invalid",
    });
  }
  return idx;
}

export class PathRegistry implements RegistrySource {
  readonly kind = "path" as const;
  readonly location: string;
  private cached: RegistryIndex | undefined;

  constructor(location: string) {
    const abs = resolve(location);
    this.location = existsSync(abs) && statSync(abs).isFile() ? dirname(abs) : abs;
  }

  async index(): Promise<RegistryIndex> {
    if (this.cached) return this.cached;
    const p = join(this.location, "registry.json");
    if (!existsSync(p)) {
      throw new CliError(`No registry at ${this.location} (missing registry.json).`, {
        hint: "Pass a HarnessKit checkout's registry/ directory, a built registry/r/ directory, or an http(s) URL to one.",
        code: "registry_missing",
      });
    }
    this.cached = checkIndex(parseJson<RegistryIndex>(readFileSync(p, "utf8"), p), p);
    return this.cached;
  }

  private readonly items = new Map<string, LoadedItem>();

  async item(name: string): Promise<LoadedItem> {
    const hit = this.items.get(name);
    if (hit) return hit;
    const loaded = await this.load(name);
    this.items.set(name, loaded);
    return loaded;
  }

  private async load(name: string): Promise<LoadedItem> {
    const idx = await this.index();
    const candidates = [join(this.location, "items", `${name}.json`), join(this.location, `${name}.json`)];
    const p = candidates.find((c) => existsSync(c));
    if (!p) throw new CliError(`Registry ${this.location} lists "${name}" but has no manifest for it.`, { code: "registry_invalid" });
    const item = parseJson<RegistryItem>(readFileSync(p, "utf8"), p);
    const root = idx.sourceRoot !== undefined ? resolve(this.location, idx.sourceRoot) : this.location;
    const files = item.files.map((f) => {
      if (typeof f.content === "string") return { path: f.path, target: f.target, content: f.content };
      const src = join(root, f.path);
      if (!existsSync(src)) {
        throw new CliError(`Registry item "${name}" references a missing file: ${f.path}`, {
          hint: "Validate the registry with `node cli/scripts/build-registry.ts --check`.",
          code: "registry_invalid",
        });
      }
      return { path: f.path, target: f.target, content: readFileSync(src, "utf8") };
    });
    return { ...normalizeItem(item), files };
  }
}

export class UrlRegistry implements RegistrySource {
  readonly kind = "url" as const;
  readonly location: string;
  private cached: RegistryIndex | undefined;

  constructor(url: string) {
    this.location = url.replace(/\/registry\.json$/, "").replace(/\/+$/, "");
  }

  private async get<T>(file: string): Promise<T> {
    const url = `${this.location}/${file}`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
    } catch (err) {
      throw new CliError(`Could not reach registry ${url}: ${err instanceof Error ? err.message : String(err)}`, {
        hint: "Check the URL and your network, or pass a local path with --registry.",
        code: "registry_unreachable",
      });
    }
    if (!res.ok) {
      throw new CliError(`Registry ${url} returned HTTP ${res.status}.`, {
        hint: res.status === 404 ? "The URL must point at a built registry directory (the contents of registry/r/)." : "Try again, or pass a local path with --registry.",
        code: "registry_unreachable",
      });
    }
    return parseJson<T>(await res.text(), url);
  }

  async index(): Promise<RegistryIndex> {
    this.cached ??= checkIndex(await this.get<RegistryIndex>("registry.json"), `${this.location}/registry.json`);
    return this.cached;
  }

  private readonly items = new Map<string, Promise<LoadedItem>>();

  item(name: string): Promise<LoadedItem> {
    let p = this.items.get(name);
    if (!p) {
      p = this.load(name);
      this.items.set(name, p);
    }
    return p;
  }

  private async load(name: string): Promise<LoadedItem> {
    const item = await this.get<RegistryItem>(`${encodeURIComponent(name)}.json`);
    for (const f of item.files) {
      if (typeof f.content !== "string") {
        throw new CliError(`Remote registry item "${name}" has no inlined content for ${f.path}.`, {
          hint: "Remote registries must be built ones (registry/r/). Build with `node cli/scripts/build-registry.ts`.",
          code: "registry_invalid",
        });
      }
    }
    return normalizeItem(item) as LoadedItem;
  }
}

function normalizeItem(item: RegistryItem): RegistryItem {
  return {
    ...item,
    dependencies: item.dependencies ?? [],
    devDependencies: item.devDependencies ?? [],
    registryDependencies: item.registryDependencies ?? [],
  };
}

export type ResolvedRegistry = { source: RegistrySource; from: "flag" | "config" | "env" | "default"; display: string };

export function sourceFor(value: string, base: string): RegistrySource {
  if (/^https?:\/\//i.test(value)) return new UrlRegistry(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw usageError(`Unsupported registry URL scheme: ${value}`, "Use a local path or an http(s) URL.");
  }
  return new PathRegistry(isAbsolute(value) ? value : resolve(base, value));
}

/** The default registry: the local checkout around cwd, else the checkout this CLI runs from. */
export function defaultRegistryPath(cwd: string): string | undefined {
  const root = findRepoRoot(cwd) ?? cliRepoRoot();
  return root ? join(root, "registry") : undefined;
}

/**
 * Resolution order: --registry, then harnesskit.json `registry`, then
 * HARNESSKIT_REGISTRY, then the local checkout. Nothing is hosted yet, so
 * there is no remote default.
 */
export function resolveRegistry(opts: {
  flag?: string | undefined;
  config?: { registry: string | null; dir: string } | undefined;
  env?: string | undefined;
  cwd: string;
  /** Override the default (tests); null means "no default available". */
  defaultPath?: string | null;
}): ResolvedRegistry {
  if (opts.flag) return { source: sourceFor(opts.flag, opts.cwd), from: "flag", display: opts.flag };
  if (opts.config?.registry) return { source: sourceFor(opts.config.registry, opts.config.dir), from: "config", display: opts.config.registry };
  if (opts.env) return { source: sourceFor(opts.env, opts.cwd), from: "env", display: opts.env };
  const local = opts.defaultPath === undefined ? defaultRegistryPath(opts.cwd) : (opts.defaultPath ?? undefined);
  if (local) return { source: new PathRegistry(local), from: "default", display: local };
  throw new CliError("No registry configured, and this is not a HarnessKit checkout.", {
    hint: "Pass --registry <path|url> (a checkout's registry/ dir, or a built registry/r/ dir or URL), set \"registry\" in harnesskit.json, or set HARNESSKIT_REGISTRY. No hosted registry exists yet.",
    code: "registry_missing",
  });
}

/** Look up names in the index, failing with a suggestion for unknown ones. */
export function assertKnown(index: RegistryIndex, names: string[]): void {
  const known = index.items.map((i) => i.name);
  for (const n of names) {
    if (!known.includes(n)) {
      const s = suggest(n, known);
      throw new CliError(`Unknown registry item "${n}".`, {
        hint: s ? `Did you mean "${s}"? Run \`harnesskit list\` to see every item.` : "Run `harnesskit list` to see every item.",
        exitCode: 1,
        code: "unknown_item",
      });
    }
  }
}

/** Load the transitive registryDependencies closure of `names`, dependencies first. */
export async function resolveClosure(source: RegistrySource, names: string[]): Promise<LoadedItem[]> {
  const index = await source.index();
  assertKnown(index, names);
  const loaded = new Map<string, LoadedItem>();
  const order: LoadedItem[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = async (name: string, chain: string[]) => {
    const s = state.get(name);
    if (s === "done") return;
    if (s === "visiting") {
      throw new CliError(`Registry dependency cycle: ${[...chain, name].join(" → ")}.`, { code: "registry_invalid" });
    }
    state.set(name, "visiting");
    assertKnown(index, [name]);
    const item = loaded.get(name) ?? (await source.item(name));
    loaded.set(name, item);
    for (const dep of item.registryDependencies) await visit(dep, [...chain, name]);
    state.set(name, "done");
    order.push(item);
  };
  for (const n of names) await visit(n, []);
  return order;
}

export type PlannedFile = {
  item: string;
  source: string;
  /** Target relative to the project (cwd), posix. */
  target: string;
  content: string;
};

/**
 * Compute every file `add` would write: targets under `installDir`, with
 * relative imports rewritten to the copied locations so the tree compiles
 * standalone.
 */
export function planFiles(items: LoadedItem[], installDir: string): PlannedFile[] {
  const dir = toPosix(installDir).replace(/\/+$/, "") || ".";
  const targets = new Map<string, string>();
  for (const it of items) for (const f of it.files) targets.set(f.path, posix.join(dir, f.target));
  const out: PlannedFile[] = [];
  for (const it of items) {
    for (const f of it.files) {
      const target = targets.get(f.path)!;
      const r = rewriteImports(f.content, f.path, target, targets);
      if (r.unresolved.length) {
        throw new CliError(`Registry item "${it.name}" file ${f.path} imports ${r.unresolved.join(", ")}, which no item in its closure provides.`, {
          hint: "This is a registry bug. Validate with `node cli/scripts/build-registry.ts --check`.",
          code: "registry_invalid",
        });
      }
      out.push({ item: it.name, source: f.path, target, content: r.content });
    }
  }
  return out;
}

/** Split "name@range" (or "@scope/name@range") into name and range. */
export function splitDependency(dep: string): { name: string; range: string | undefined } {
  const at = dep.lastIndexOf("@");
  if (at > 0) return { name: dep.slice(0, at), range: dep.slice(at + 1) };
  return { name: dep, range: undefined };
}
