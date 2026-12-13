#!/usr/bin/env node
/**
 * Copies the repository files the site renders into site/.
 *
 * The site deploys with only site/ as the project root, so pages cannot read
 * ../ at build time. They import these committed copies instead:
 *
 *   src/data/guide.json      docs/guide/*.md, the user guide (every /docs page)
 *   src/data/results.json    the README's "## Results" section (/benchmarks)
 *   public/results.svg       the results chart from docs/assets/ (the site is dark only)
 *
 * Run it after changing any of them:
 *
 *   pnpm sync-data            write the copies
 *   pnpm sync-data --check    exit 1 if a committed copy differs from its source
 *   pnpm sync-data --repo <dir>
 *
 * `pnpm verify` runs the same comparison in its docs check, so a stale copy
 * fails verification.
 *
 * Runs on Node's type stripping (Node 22.18+): erasable syntax only.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SITE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = path.join(SITE_DIR, "src", "data");

export interface SyncedFile {
  /** Where it is written, relative to site/. */
  file: string;
  /** Where it comes from, relative to the repository root. */
  source: string;
  content: string;
}

/** One guide page: its file, its URL slug ("" for the guide's README) and its Markdown. */
export interface GuidePage {
  file: string;
  slug: string;
  title: string;
  markdown: string;
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

/** The guide's pages in reading order: README.md first, then 01-…md to 15-…md. */
export function guidePages(guideDir: string): GuidePage[] {
  const files = readdirSync(guideDir)
    .filter((f) => f === "README.md" || /^\d\d-[a-z0-9-]+\.md$/.test(f))
    .sort((a, b) => (a === "README.md" ? -1 : b === "README.md" ? 1 : a < b ? -1 : 1));
  return files.map((file) => {
    const markdown = readFileSync(path.join(guideDir, file), "utf8");
    const h1 = markdown.match(/^# (.+)$/m)?.[1];
    if (!h1) throw new Error(`sync-data: docs/guide/${file} has no # title`);
    return {
      file,
      slug: file === "README.md" ? "" : file.slice(3, -3),
      // "4 · The kits" → "The kits"
      title: h1.replace(/^\d+\s*·\s*/, "").trim(),
      markdown,
    };
  });
}

/**
 * The README's "## Results" section as Markdown the site's renderer reads: the chart's HTML
 * is dropped (the page shows the chart itself), the methodology <details> becomes a
 * "## Methodology" heading, and the table header's <br><sub> notes become plain text.
 */
export function readmeResults(md: string): string {
  const section = md.split(/^## Results\s*$/m)[1]?.split(/^## /m)[0];
  if (!section) throw new Error("sync-data: README.md has no ## Results section");
  return (
    section
      .replace(/<p align="center">[\s\S]*?<\/p>\n?/g, "")
      .replace(/<details>\s*<summary><b>([^<]+)<\/b><\/summary>/g, "## $1")
      .replace(/<\/details>/g, "")
      .replace(/<br><sub>([^<]+)<\/sub>/g, " · $1")
      .replace(/ <sub>\(([^<]+)\)<\/sub>/g, " ($1)")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

/** Build every copy from the repository at `repoRoot`. Throws if a source is missing. */
export function generate(repoRoot: string): SyncedFile[] {
  const at = (rel: string) => {
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) throw new Error(`sync-data: ${rel} not found under ${repoRoot}`);
    return abs;
  };
  return [
    { file: "src/data/guide.json", source: "docs/guide/*.md", content: json(guidePages(at("docs/guide"))) },
    { file: "src/data/results.json", source: "README.md (## Results)", content: json({ markdown: readmeResults(readFileSync(at("README.md"), "utf8")) }) },
    { file: "public/results.svg", source: "docs/assets/results-dark.svg", content: readFileSync(at("docs/assets/results-dark.svg"), "utf8") },
  ];
}

export interface StaleFile {
  file: string;
  source: string;
  problem: "missing" | "differs";
}

/** Compare the committed copies with freshly generated ones. */
export function check(repoRoot: string, siteDir = SITE_DIR): StaleFile[] {
  const stale: StaleFile[] = [];
  for (const f of generate(repoRoot)) {
    const target = path.join(siteDir, f.file);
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
      console.log("sync-data: the site's copies match their sources");
      return 0;
    }
    for (const s of stale) console.error(`  ✗ ${s.file} ${s.problem === "missing" ? "is missing" : "differs from"} ${s.source}`);
    console.error("sync-data: run `pnpm sync-data` and commit the result");
    return 1;
  }

  for (const f of generate(repoRoot)) {
    const target = path.join(SITE_DIR, f.file);
    mkdirSync(path.dirname(target), { recursive: true });
    const before = existsSync(target) ? readFileSync(target, "utf8") : null;
    if (before !== f.content) writeFileSync(target, f.content);
    console.log(`  ${before === f.content ? "=" : "✓"} ${f.file}  ← ${f.source}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
