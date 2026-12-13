/** Shared types for the site verification harness. */

export type Status = "pass" | "fail" | "skip";
export type Level = "error" | "warn" | "info";

export interface Finding {
  level: Level;
  /** Short kebab-case rule id, e.g. `placeholder-href`. */
  rule: string;
  message: string;
  /** Page path the finding belongs to, e.g. `/docs/quickstart`. */
  page?: string;
  /** CSS selector of the offending element, when known. */
  selector?: string;
  /** Offending text, href or value. */
  text?: string;
}

export interface CheckResult {
  id: CheckId;
  title: string;
  status: Status;
  summary: string;
  durationMs: number;
  findings: Finding[];
}

export const CHECK_IDS = [
  "build",
  "links",
  "claims",
  "docs",
  "a11y",
  "responsive",
  "console",
  "meta",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface Options {
  only: Set<CheckId>;
  json: boolean;
  external: boolean;
  verbose: boolean;
  rebuild: boolean;
  /** Verify an already running site instead of building and starting one. */
  url?: string;
  repoRoot: string;
}

/** A run of text that belongs to one block-level element (see browser.ts). */
export interface TextBlock {
  id: number;
  parent: number | null;
  selector: string;
  text: string;
  /** Set when the block is inside an element marked `data-claim-source`. */
  claim: { source: string; value: string | null; selector: string } | null;
  /** Inside `[data-feature-status="planned"]`. */
  planned: boolean;
  /** Inside `[data-feature-status="dropped"]`: copy that says a feature will not be built. */
  dropped: boolean;
  /** Inside `<pre>` or `<code>`. */
  code: boolean;
}

export interface LinkInfo {
  href: string;
  abs: string;
  selector: string;
  text: string;
  inNav: boolean;
}

export interface PageData {
  title: string;
  lang: string;
  description: string | null;
  canonical: string | null;
  og: Record<string, string>;
  h1: string[];
  ids: string[];
  links: LinkInfo[];
  blocks: TextBlock[];
  claims: { selector: string; source: string; value: string | null; text: string }[];
  codeBlocks: { selector: string; text: string; planned: boolean; pre: boolean }[];
  registryItems: { name: string; selector: string }[];
  benchmarkRows: { id: string; selector: string; text: string }[];
  bannedMarkup: { rule: string; selector: string; text: string }[];
}

export interface ConsoleEvent {
  kind: "console" | "pageerror" | "requestfailed" | "http-error";
  page: string;
  text: string;
  width?: number;
}

export interface CrawledPage {
  path: string;
  status: number;
  contentType: string;
  /** Set for HTML pages that returned 2xx. */
  data?: PageData;
  /** Where the crawler first found a link to this path (null for seeds). */
  from: { page: string; selector: string; href: string } | null;
  seed: boolean;
}

export interface Crawl {
  base: string;
  pages: CrawledPage[];
  external: { href: string; page: string; selector: string }[];
  console: ConsoleEvent[];
}

/** Everything a check may need. Lazily filled by the runner. */
export interface Context {
  opts: Options;
  siteDir: string;
  repoRoot: string;
  outDir: string;
  config: HarnessConfig;
  build?: { ok: boolean; routes: string[]; log: string };
  base?: string;
  crawl?: Crawl;
  /** Console events from non-crawl visits (a11y, responsive). */
  extraConsole: ConsoleEvent[];
}

export interface HarnessConfig {
  seeds: string[];
  expectedRoutes: string[];
  placeholderHrefs: string[];
  widths: number[];
  benchmarkPages: string[];
  /** The results file whose pending entries benchmark pages must show; null for none. */
  evalsResults?: string | null;
  repoPathRoots: string[];
  /**
   * Documented build-output directories (e.g. `registry/r`). A missing repo
   * path under one of these is accepted only if git ignores it, i.e. it is a
   * generated location rather than a typo.
   */
  generatedPaths?: { path: string; reason: string }[];
  ignoreConsole: string[];
  ignoreRequests: string[];
  axe: { tags: string[]; failImpacts: string[]; disableRules: string[] };
}

export function htmlPages(crawl: Crawl): (CrawledPage & { data: PageData })[] {
  return crawl.pages.filter((p): p is CrawledPage & { data: PageData } => !!p.data);
}
