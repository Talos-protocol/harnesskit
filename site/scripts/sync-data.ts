#!/usr/bin/env node
/**
 * Copies the repository files the site renders into site/src/data/.
 *
 * The site deploys with only site/ as the project root, so pages cannot read
 * ../ at build time. They import these committed copies instead. Run this
 * after changing the CLI, the registry, the eval results or the capability
 * table:
 *
 *   pnpm sync-data            write site/src/data/*.json
 *   pnpm sync-data --check    exit 1 if a committed copy differs from its source
 *   pnpm sync-data --repo <dir>
 *
 * `pnpm verify` runs the same comparison in its docs check, so stale data
 * fails verification.
 *
 * Runs on Node's type stripping (Node 22.18+): erasable syntax only.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = path.join(SITE_DIR, "src", "data");

export interface SyncedFile {
  /** File name inside site/src/data/. */
  file: string;
  /** Where it comes from, relative to the repository root. */
  source: string;
  content: string;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

/** Build every data file from the repository at `repoRoot`. Throws if a source is missing. */
export function generate(repoRoot: string): SyncedFile[] {
  const at = (rel: string) => {
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) throw new Error(`sync-data: ${rel} not found under ${repoRoot}`);
    return abs;
  };

  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  const help = execFileSync(process.execPath, [at("cli/src/index.ts"), "help", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const registry = readJson(at("registry/registry.json")) as { items: { name: string }[] };
  const itemsDir = at("registry/items");
  const order = new Map(registry.items.map((item, i) => [item.name, i]));
  const rank = (name: string) => order.get(name) ?? Number.MAX_SAFE_INTEGER;
  const items = readdirSync(itemsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(path.join(itemsDir, f)) as { name: string })
    .sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : 1));

  return [
    { file: "status.json", source: "README.md (## Status)", content: json(readmeStatus(readFileSync(at("README.md"), "utf8"))) },
    { file: "cli-help.json", source: "node cli/src/index.ts help --json", content: json(JSON.parse(help)) },
    { file: "registry.json", source: "registry/registry.json", content: json(registry) },
    { file: "registry-items.json", source: "registry/items/*.json", content: json(items) },
    { file: "evals-latest.json", source: "evals/results/latest.json", content: json(readJson(at("evals/results/latest.json"))) },
    { file: "anthropic-capabilities.json", source: "capabilities/anthropic.json", content: json(readJson(at("capabilities/anthropic.json"))) },
  ];
}

/**
 * The root README's Status table, its "**Not built yet**" list and its optional
 * "**Dropped by design**" paragraph, which /docs/status mirrors. Throws if the
 * table or the Not built yet list is missing, so a README rewrite cannot
 * silently empty the status page.
 */
export function readmeStatus(md: string): {
  areas: { area: string; state: string }[];
  notBuilt: string[];
  dropped: { label: string | null; text: string } | null;
} {
  const section = md.split(/^## Status\s*$/m)[1]?.split(/^## /m)[0];
  if (!section) throw new Error("sync-data: README.md has no ## Status section");
  const areas = section
    .split("\n")
    .filter((l) => /^\|.*\|\s*$/.test(l) && !/^\|\s*-/.test(l))
    .map((l) => l.trim().slice(1, -1).split("|").map((c) => c.trim()))
    .slice(1)
    .map(([area, state]) => ({ area: area ?? "", state: state ?? "" }));
  const nb = section.match(/\*\*Not built yet\*\*([^\n]*)/);
  if (areas.length === 0 || !nb) throw new Error("sync-data: README.md Status table or Not built yet list not found");
  const list = (text: string) =>
    text
      .replace(/^[^:]*:\s*/, "")
      .replace(/\.\s*$/, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
  const notBuilt = list(nb[1]);
  // Optional: "**Dropped by design** (ADR-…): a; b. <one-sentence rationale>"
  const dr = section.match(/\*\*Dropped by design\*\*([^\n]*)/);
  const dropped = dr ? { label: dr[1].match(/^\s*\(([^)]+)\)/)?.[1] ?? null, text: dr[1].replace(/^[^:]*:\s*/, "").trim() } : null;
  return { areas, notBuilt, dropped };
}

export interface StaleFile {
  file: string;
  source: string;
  problem: "missing" | "differs";
}

/** Compare the committed copies with freshly generated ones. */
export function check(repoRoot: string, dataDir = DATA_DIR): StaleFile[] {
  const stale: StaleFile[] = [];
  for (const f of generate(repoRoot)) {
    const target = path.join(dataDir, f.file);
    if (!existsSync(target)) stale.push({ file: f.file, source: f.source, problem: "missing" });
    else if (readFileSync(target, "utf8") !== f.content) stale.push({ file: f.file, source: f.source, problem: "differs" });
  }
  return stale;
}

function main(argv: string[]): number {
  let repoRoot = path.resolve(SITE_DIR, "..");
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") checkOnly = true;
    else if (a === "--repo") repoRoot = path.resolve(argv[++i] ?? ".");
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/sync-data.ts [--check] [--repo <dir>]");
      return 0;
    } else {
      console.error(`sync-data: unknown option ${a}`);
      return 2;
    }
  }

  if (checkOnly) {
    const stale = check(repoRoot);
    if (stale.length === 0) {
      console.log("sync-data: site/src/data matches its sources");
      return 0;
    }
    for (const s of stale) console.error(`  ✗ src/data/${s.file} ${s.problem === "missing" ? "is missing" : "differs from"} ${s.source}`);
    console.error("sync-data: run `pnpm sync-data` and commit the result");
    return 1;
  }

  mkdirSync(DATA_DIR, { recursive: true });
  for (const f of generate(repoRoot)) {
    const target = path.join(DATA_DIR, f.file);
    const before = existsSync(target) ? readFileSync(target, "utf8") : null;
    if (before !== f.content) writeFileSync(target, f.content);
    console.log(`  ${before === f.content ? "=" : "✓"} src/data/${f.file}  ← ${f.source}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
