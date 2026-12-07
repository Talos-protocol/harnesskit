/**
 * Optional inputs produced by other workstreams. Each loader returns null
 * (with a reason) when the input does not exist yet, so checks can SKIP.
 * Shapes are normalised loosely because the producers are still being built.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type Missing = { missing: string };
export const isMissing = (x: unknown): x is Missing => !!x && typeof x === "object" && "missing" in x;

// ---------------------------------------------------------------- evals

export interface BenchmarkEntry {
  id: string;
  name: string;
  status: string;
  raw: unknown;
}

export const EVALS_RESULTS = "evals/results/latest.json";

export function loadEvalResults(repoRoot: string): { json: unknown; entries: BenchmarkEntry[] } | Missing {
  const file = path.join(repoRoot, EVALS_RESULTS);
  if (!existsSync(file)) return { missing: `${EVALS_RESULTS} not found` };
  const json = JSON.parse(readFileSync(file, "utf8"));
  const latest = latestEntries(json);
  if (latest) return { json, entries: latest };
  const list = pickArray(json, ["entries", "results", "runs", "rows", "benchmarks", "items"]);
  const entries = list.map((e, i) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const id = String(o.id ?? o.key ?? o.slug ?? o.name ?? o.strategy ?? `#${i}`);
    const name = String(o.name ?? o.title ?? o.strategy ?? o.id ?? id);
    return { id, name, status: String(o.status ?? o.state ?? "").toLowerCase(), raw: e };
  });
  return { json, entries };
}

/**
 * The evals export format (`"schema": "harnesskit-evals/latest/<v>"`, written by
 * `node ts/src/evals/cli.ts export`) nests its results, so the generic loader
 * would find no entries and every pending check would pass vacuously. Its
 * entries, with the ids pages use in data-benchmark-id:
 *
 * - `<component eval id>` for each L2 result (`components.results[]`), status "measured";
 * - `<suite>/sanity/oracle` and `<suite>/sanity/null`, status "sanity";
 * - `<suite>/<model>` for each expected live-model run, with its own status ("pending").
 */
function latestEntries(json: unknown): BenchmarkEntry[] | null {
  const o = (json ?? {}) as Record<string, unknown>;
  if (typeof o.schema !== "string" || !o.schema.startsWith("harnesskit-evals/latest/")) return null;
  const entries: BenchmarkEntry[] = [];
  const components = ((o.components as Record<string, unknown> | undefined)?.results ?? []) as Record<string, unknown>[];
  for (const c of components) {
    const id = String(c.id);
    entries.push({ id, name: id, status: String(c.status ?? "measured").toLowerCase(), raw: c });
  }
  const suites = (Array.isArray(o.suites) ? o.suites : []) as Record<string, unknown>[];
  for (const s of suites) {
    const suiteId = String(s.id);
    const sanity = (s.sanity ?? {}) as Record<string, unknown>;
    for (const mode of Object.keys(sanity).sort()) {
      entries.push({ id: `${suiteId}/sanity/${mode}`, name: `${suiteId} sanity ${mode}`, status: "sanity", raw: sanity[mode] });
    }
    for (const m of (Array.isArray(s.models) ? s.models : []) as Record<string, unknown>[]) {
      const model = String(m.model);
      entries.push({ id: `${suiteId}/${model}`, name: `${suiteId} · ${model}`, status: String(m.status ?? "").toLowerCase(), raw: m });
    }
  }
  return entries;
}

// ---------------------------------------------------------------- CLI

export interface CliCommand {
  /** Space-joined path, e.g. `add` or `repro run`. */
  path: string;
  flags: Set<string>;
  subcommands: string[];
  /** Forwards its arguments to another CLI (`"passthrough": true` in help --json); flags are not its own. */
  passthrough: boolean;
}
export interface CliSpec {
  commands: Map<string, CliCommand>;
  globalFlags: Set<string>;
  source: string;
}

export const CLI_ENTRY = "cli/src/index.ts";

/**
 * `node cli/src/index.ts help --json`. `HARNESSKIT_HELP_JSON=<file>` points
 * at a saved help document instead (useful before the CLI lands).
 */
export function loadCliSpec(repoRoot: string): CliSpec | Missing {
  let json: unknown;
  let source: string;
  const override = process.env.HARNESSKIT_HELP_JSON;
  if (override) {
    json = JSON.parse(readFileSync(path.resolve(override), "utf8"));
    source = override;
  } else {
    const entry = path.join(repoRoot, CLI_ENTRY);
    if (!existsSync(entry)) return { missing: `${CLI_ENTRY} not found` };
    let out: string;
    try {
      out = execFileSync(process.execPath, [entry, "help", "--json"], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { stdout?: string; message: string };
      if (!e.stdout) throw new Error(`\`node ${CLI_ENTRY} help --json\` failed: ${e.message}`);
      out = e.stdout;
    }
    json = JSON.parse(out);
    source = `node ${CLI_ENTRY} help --json`;
  }
  return { ...normaliseCli(json), source };
}

const flagName = (f: unknown): string[] => {
  if (typeof f === "string") return f.split(/[\s,|=]+/).filter((t) => t.startsWith("-"));
  if (f && typeof f === "object") {
    const o = f as Record<string, unknown>;
    const out: string[] = [];
    for (const k of ["name", "long", "flag", "short", "alias"]) {
      const v = o[k];
      if (typeof v === "string") {
        const parts = flagName(v);
        out.push(...(parts.length ? parts : [`${k === "short" || v.length === 1 ? "-" : "--"}${v}`]));
      }
    }
    if (Array.isArray(o.aliases)) for (const a of o.aliases) out.push(...flagName(a));
    return out;
  }
  return [];
};

function normaliseCli(json: unknown): Omit<CliSpec, "source"> {
  const commands = new Map<string, CliCommand>();
  const root = (json ?? {}) as Record<string, unknown>;
  const globalFlags = new Set<string>(["--help", "-h", "--version", "-V", "--json"]);
  for (const k of ["globalFlags", "global_flags", "flags", "options"]) {
    const v = root[k];
    if (Array.isArray(v)) v.flatMap(flagName).forEach((f) => globalFlags.add(f));
  }

  const visit = (list: unknown, prefix: string) => {
    const entries: [string, Record<string, unknown>][] = Array.isArray(list)
      ? list.map((c) => {
          const o = (typeof c === "string" ? { name: c } : c) as Record<string, unknown>;
          return [String(o.name ?? o.command ?? ""), o];
        })
      : list && typeof list === "object"
        ? Object.entries(list as Record<string, Record<string, unknown>>)
        : [];
    for (const [rawName, o] of entries) {
      // `name` may carry usage text such as "add <item>…".
      const name = rawName.split(/\s+/)[0];
      if (!name) continue;
      const full = prefix ? `${prefix} ${name}` : name;
      const flags = new Set<string>();
      for (const k of ["flags", "options", "opts"]) {
        const v = o?.[k];
        if (Array.isArray(v)) v.flatMap(flagName).forEach((f) => flags.add(f));
        else if (v && typeof v === "object") Object.keys(v).forEach((f) => flags.add(f.startsWith("-") ? f : `--${f}`));
      }
      const subs = o?.subcommands ?? o?.commands;
      const cmd: CliCommand = { path: full, flags, subcommands: [], passthrough: o?.passthrough === true };
      commands.set(full, cmd);
      for (const a of Array.isArray(o?.aliases) ? (o.aliases as string[]) : []) commands.set(prefix ? `${prefix} ${a}` : a, cmd);
      if (subs) {
        visit(subs, full);
        cmd.subcommands = [...commands.keys()].filter((k) => k.startsWith(full + " ")).map((k) => k.slice(full.length + 1));
      }
    }
  };
  visit(Array.isArray(json) ? json : (root.commands ?? root.subcommands ?? []), "");
  return { commands, globalFlags };
}

// ---------------------------------------------------------------- registry

export const REGISTRY_JSON = "registry/registry.json";

export function loadRegistryNames(repoRoot: string): { names: Set<string> } | Missing {
  const file = path.join(repoRoot, REGISTRY_JSON);
  if (!existsSync(file)) return { missing: `${REGISTRY_JSON} not found` };
  const json = JSON.parse(readFileSync(file, "utf8"));
  const list = pickArray(json, ["items", "registry", "entries", "components"]);
  const names = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== "string" || !v) return;
    names.add(v);
    names.add(v.split("/").pop()!);
  };
  for (const item of list) {
    if (typeof item === "string") add(item);
    else if (item && typeof item === "object") {
      const o = item as Record<string, unknown>;
      add(o.id);
      add(o.name);
      add(o.slug);
      if (Array.isArray(o.aliases)) o.aliases.forEach(add);
    }
  }
  if (!Array.isArray(json) && json && typeof json === "object" && list.length === 0) {
    // Map form: { "<id>": {...} }
    for (const k of Object.keys(json)) if (!k.startsWith("$")) add(k);
  }
  return { names };
}

// ---------------------------------------------------------------- README

/** Items of the root README's "**Not built yet**" paragraph, split on `;`. */
export function loadNotBuilt(repoRoot: string): { items: string[]; text: string } | Missing {
  return loadReadmeList(repoRoot, "Not built yet");
}

/**
 * The root README's "**Dropped by design**" paragraph: features that were
 * designed once and will not be built. Missing when the README has none.
 */
export function loadDropped(repoRoot: string): { items: string[]; text: string } | Missing {
  return loadReadmeList(repoRoot, "Dropped by design");
}

/** A bold-labelled README paragraph (`**<label>** …: a; b; c.`), split on `;`. */
function loadReadmeList(repoRoot: string, label: string): { items: string[]; text: string } | Missing {
  const file = path.join(repoRoot, "README.md");
  if (!existsSync(file)) return { missing: "README.md not found" };
  const md = readFileSync(file, "utf8");
  const m = md.match(new RegExp(`\\*\\*${label}\\*\\*([^\\n]*(?:\\n(?!\\n)[^\\n]*)*)`, "i"));
  if (!m) return { missing: `README.md has no "**${label}**" paragraph` };
  const text = m[1].replace(/^[^:]*:\s*/, "").replace(/\.\s*$/, "");
  return { items: text.split(";").map((s) => s.trim()).filter(Boolean), text };
}

// ---------------------------------------------------------------- helpers

function pickArray(json: unknown, keys: string[]): unknown[] {
  if (Array.isArray(json)) return json;
  if (json && typeof json === "object") {
    const o = json as Record<string, unknown>;
    for (const k of keys) if (Array.isArray(o[k])) return o[k] as unknown[];
    for (const k of keys)
      if (o[k] && typeof o[k] === "object")
        return Object.entries(o[k] as Record<string, unknown>).map(([id, v]) =>
          v && typeof v === "object" ? { id, ...(v as object) } : { id, value: v },
        );
  }
  return [];
}

/** Every numeric leaf of a JSON document (numbers and numeric strings). */
export function numericLeaves(json: unknown, out: number[] = []): number[] {
  if (typeof json === "number") out.push(json);
  else if (typeof json === "string") {
    const n = Number(json.replace(/[,%$×x]/g, ""));
    if (json.trim() !== "" && Number.isFinite(n)) out.push(n);
  } else if (Array.isArray(json)) json.forEach((v) => numericLeaves(v, out));
  else if (json && typeof json === "object") Object.values(json).forEach((v) => numericLeaves(v, out));
  return out;
}

/** Resolve an RFC 6901 JSON pointer (`/a/0/b`). */
export function jsonPointer(json: unknown, pointer: string): unknown {
  if (!pointer || pointer === "/") return json;
  let cur: unknown = json;
  for (const raw of pointer.replace(/^\//, "").split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur && typeof cur === "object" && key in (cur as object)) cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}
