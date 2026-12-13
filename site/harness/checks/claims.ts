import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EVALS_RESULTS, isMissing, jsonPointer, loadEvalResults, numericLeaves } from "../lib/inputs.ts";
import type { Context, Finding, TextBlock } from "../lib/types.ts";
import { htmlPages } from "../lib/types.ts";
import { harnessDir, matchPath, readJsonFile, truncate } from "../lib/util.ts";

interface Rule {
  id: string;
  pattern: string;
  flags?: string;
  message?: string;
  /** Allowed inside an element with data-claim-source (then checked against that source). */
  unlessSourced?: boolean;
}
export interface ClaimsFile {
  banned: Rule[];
  bannedMarkup: { id: string; selector: string; message: string }[];
  metrics: Rule[];
  /** A metric literal allowed on the given pages because `source` backs it. */
  allow: { value: string; source: string; pages?: string[]; note?: string }[];
  /** Literal text that looks like a metric but is not one (e.g. "80×24" terminal size). */
  ignore: { text: string; reason: string; pages?: string[] }[];
  pending: { pattern: string };
}

const re = (r: { pattern: string; flags?: string }) => new RegExp(r.pattern, "g" + (r.flags ?? "i").replace("g", ""));

export function loadClaims(): ClaimsFile {
  return readJsonFile<ClaimsFile>(path.join(harnessDir, "claims.json"));
}

// --------------------------------------------------------------- sources

type Source = { kind: "json"; json: unknown } | { kind: "text"; text: string };
const sourceCache = new Map<string, Source | null>();

function loadSource(repoRoot: string, file: string): Source | null {
  if (sourceCache.has(file)) return sourceCache.get(file)!;
  const abs = path.resolve(repoRoot, file);
  let src: Source | null = null;
  if (abs.startsWith(path.resolve(repoRoot) + path.sep) && existsSync(abs)) {
    const text = readFileSync(abs, "utf8");
    try {
      src = file.endsWith(".json") ? { kind: "json", json: JSON.parse(text) } : { kind: "text", text };
    } catch {
      src = { kind: "text", text };
    }
  }
  sourceCache.set(file, src);
  return src;
}

/** Parse `path/to/file.json#/json/pointer`. */
export function parseSourceRef(ref: string): { file: string; pointer: string } {
  const i = ref.indexOf("#");
  return i < 0 ? { file: ref, pointer: "" } : { file: ref.slice(0, i), pointer: ref.slice(i + 1) };
}

/** Numeric value of a displayed metric plus the rounding tolerance it implies. */
function displayed(value: string): { candidates: number[]; tol: number } | null {
  const m = value.replace(/,/g, "").match(/-?\d+(?:\.(\d+))?/);
  if (!m) return null;
  const n = Number(m[0]);
  const decimals = m[1]?.length ?? 0;
  const tol = 0.5 * 10 ** -decimals;
  let scale = 1;
  if (/\d\s?k\b/i.test(value)) scale = 1e3;
  if (/\d\s?m\b/i.test(value) && !/ms\b/i.test(value)) scale = 1e6;
  const candidates = [n * scale];
  if (value.includes("%")) candidates.push((n * scale) / 100);
  return { candidates, tol: tol * scale };
}

function sourceHas(src: Source, pointer: string, value: string): boolean {
  const d = displayed(value);
  if (src.kind === "text") {
    if (!d) return src.text.includes(value);
    return (src.text.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).some((s) => {
      const n = Number(s.replace(/,/g, ""));
      return d.candidates.some((c, i) => Math.abs(c - n) <= (i === 0 ? d.tol : d.tol / 100) + 1e-12);
    });
  }
  const target = pointer ? jsonPointer(src.json, pointer) : src.json;
  if (target === undefined) return false;
  if (!d) return JSON.stringify(target).includes(value);
  return numericLeaves(target).some((n) =>
    d.candidates.some((c, i) => Math.abs(c - n) <= (i === 0 ? d.tol : d.tol / 100) + 1e-12),
  );
}

/** True if any object on the pointer path has `status: "pending"`. */
function pointsIntoPending(json: unknown, pointer: string): boolean {
  const segs = pointer.replace(/^\//, "").split("/").filter(Boolean);
  for (let i = 0; i <= segs.length; i++) {
    const v = jsonPointer(json, "/" + segs.slice(0, i).join("/"));
    if (v && typeof v === "object" && String((v as Record<string, unknown>).status ?? "").toLowerCase() === "pending") return true;
  }
  return false;
}

// --------------------------------------------------------------- check

export function claimsCheck(ctx: Context): Finding[] {
  const rules = loadClaims();
  const findings: Finding[] = [];
  const pages = htmlPages(ctx.crawl!);
  const banned = rules.banned.map((r) => ({ ...r, re: re(r) }));
  const metrics = rules.metrics.map((r) => ({ ...r, re: re(r) }));

  for (const page of pages) {
    const pageBlocks: TextBlock[] = [
      ...page.data.blocks,
      { id: -1, parent: null, selector: "head > title", text: page.data.title, claim: null, planned: false, dropped: false, code: false },
      { id: -2, parent: null, selector: 'head > meta[name="description"]', text: page.data.description ?? "", claim: null, planned: false, dropped: false, code: false },
    ];

    // Banned copy. Matched ranges are remembered so the same text is not
    // reported a second time as an unsourced metric.
    const bannedRanges = new Map<TextBlock, [number, number][]>();
    for (const b of pageBlocks) {
      for (const rule of banned) {
        if (rule.unlessSourced && b.claim) continue;
        for (const m of b.text.matchAll(rule.re)) {
          bannedRanges.set(b, [...(bannedRanges.get(b) ?? []), [m.index, m.index + m[0].length]]);
          findings.push({
            level: "error",
            rule: `banned:${rule.id}`,
            message: rule.message ?? `banned pattern ${rule.id}`,
            page: page.path,
            selector: b.selector,
            text: `${m[0]} — "${truncate(b.text, 140)}"`,
          });
        }
      }
    }

    // Banned markup.
    for (const m of page.data.bannedMarkup) {
      const rule = rules.bannedMarkup.find((r) => r.id === m.rule);
      findings.push({ level: "error", rule: `banned:${m.rule}`, message: rule?.message ?? m.rule, page: page.path, selector: m.selector, text: truncate(m.text) });
    }

    // Metric-looking numbers must be sourced.
    for (const b of pageBlocks) {
      if (b.code) continue; // code samples are not claims
      for (const rule of metrics) {
        for (const m of b.text.matchAll(rule.re)) {
          const value = m[0].trim();
          if (bannedRanges.get(b)?.some(([s, e]) => m.index < e && m.index + m[0].length > s)) continue;
          const ignored = rules.ignore.find(
            (ig) => b.text.includes(ig.text) && ig.text.includes(value) && (!ig.pages || ig.pages.some((p) => matchPath(p, page.path))),
          );
          if (ignored) continue;

          if (b.claim) {
            const { file, pointer } = parseSourceRef(b.claim.source);
            const src = loadSource(ctx.repoRoot, file);
            if (!src) continue; // reported once per claim element below
            const viaValue = b.claim.value && displayedMatches(value, b.claim.value);
            if (!viaValue && !sourceHas(src, pointer, value)) {
              findings.push({
                level: "error",
                rule: "claim-mismatch",
                message: `"${value}" is not found in ${b.claim.source}`,
                page: page.path,
                selector: b.claim.selector,
                text: truncate(b.text),
              });
            }
            continue;
          }

          const allowed = rules.allow.find(
            (a) => norm(a.value) === norm(value) && (!a.pages || a.pages.some((p) => matchPath(p, page.path))),
          );
          if (allowed) {
            const { file, pointer } = parseSourceRef(allowed.source);
            const src = loadSource(ctx.repoRoot, file);
            if (!src || !sourceHas(src, pointer, value)) {
              findings.push({
                level: "error",
                rule: "allowlist-unbacked",
                message: `allowlisted "${value}" is not found in ${allowed.source}${src ? "" : " (file missing)"}`,
                page: page.path,
                selector: b.selector,
                text: truncate(b.text),
              });
            }
            continue;
          }

          findings.push({
            level: "error",
            rule: `unsourced-metric:${rule.id}`,
            message: `metric "${value}" has no source: wrap it in an element with data-claim-source, or allowlist it in claims.json`,
            page: page.path,
            selector: b.selector,
            text: truncate(b.text),
          });
        }
      }
    }

    // Every claim element must point at an existing source that backs its value.
    for (const c of page.data.claims) {
      const { file, pointer } = parseSourceRef(c.source);
      const src = loadSource(ctx.repoRoot, file);
      if (!src) {
        findings.push({ level: "error", rule: "claim-source-missing", message: `data-claim-source "${c.source}" does not exist`, page: page.path, selector: c.selector, text: truncate(c.text) });
        continue;
      }
      if (pointer && src.kind === "json" && jsonPointer(src.json, pointer) === undefined) {
        findings.push({ level: "error", rule: "claim-pointer-missing", message: `JSON pointer ${pointer} not found in ${file}`, page: page.path, selector: c.selector, text: truncate(c.text) });
      }
      if (c.value && !sourceHas(src, pointer, c.value)) {
        findings.push({ level: "error", rule: "claim-mismatch", message: `data-claim-value "${c.value}" is not found in ${c.source}`, page: page.path, selector: c.selector, text: truncate(c.text) });
      }
      if (file === EVALS_RESULTS && pointer && src.kind === "json" && pointsIntoPending(src.json, pointer)) {
        findings.push({ level: "error", rule: "claim-from-pending", message: `${c.source} points into an entry whose status is pending; show "pending" instead`, page: page.path, selector: c.selector, text: truncate(c.text) });
      }
    }
  }

  findings.push(...pendingCheck(ctx, rules));
  return findings;
}

function norm(s: string) {
  return s.replace(/\s+/g, "").toLowerCase();
}

/** `42%` displayed for a claim value of `0.42` or `42`. */
function displayedMatches(display: string, raw: string): boolean {
  const d = displayed(display);
  const n = Number(raw);
  if (!d || !Number.isFinite(n)) return norm(display) === norm(raw);
  return d.candidates.some((c, i) => Math.abs(c - n) <= (i === 0 ? d.tol : d.tol / 100) + 1e-12);
}

// --------------------------------------------------------------- pending

function pendingCheck(ctx: Context, rules: ClaimsFile): Finding[] {
  const findings: Finding[] = [];
  const pendingRe = new RegExp(rules.pending.pattern, "i");
  const benchPages = htmlPages(ctx.crawl!).filter((p) => ctx.config.benchmarkPages.some((g) => matchPath(g, p.path)));
  const pageText = (p: (typeof benchPages)[number]) => p.data.blocks.map((b) => b.text).join("\n");

  if (benchPages.length === 0) {
    findings.push({ level: "info", rule: "skip:pending", message: "no benchmark page was crawled; pending check skipped" });
    return findings;
  }

  if (ctx.config.evalsResults === null) {
    findings.push({ level: "info", rule: "skip:pending", message: "config.json evalsResults is null: no pending-results file to mirror" });
    return findings;
  }
  const results = loadEvalResults(ctx.repoRoot);
  if (isMissing(results)) {
    findings.push({ level: "info", rule: "skip:pending-entries", message: `${results.missing}: every benchmark value must read as pending` });
    for (const p of benchPages) {
      if (!pendingRe.test(pageText(p))) {
        findings.push({ level: "error", rule: "pending-missing", message: `no ${EVALS_RESULTS} exists, so benchmark results must be shown as pending`, page: p.path, selector: "body" });
      }
    }
    return findings;
  }

  const pending = results.entries.filter((e) => e.status === "pending");
  const statusById = new Map(results.entries.map((e) => [e.id, e.status]));
  for (const p of benchPages) {
    for (const row of p.data.benchmarkRows) {
      const status = statusById.get(row.id);
      if (status === undefined) {
        findings.push({ level: "error", rule: "benchmark-unknown", message: `data-benchmark-id "${row.id}" is not in ${EVALS_RESULTS}`, page: p.path, selector: row.selector, text: truncate(row.text) });
      } else if (status === "pending" && !pendingRe.test(row.text)) {
        findings.push({ level: "error", rule: "pending-missing", message: `entry "${row.id}" is pending but its row does not say so`, page: p.path, selector: row.selector, text: truncate(row.text) });
      }
    }
  }
  for (const e of pending) {
    const shown = benchPages.some(
      (p) => p.data.benchmarkRows.some((r) => r.id === e.id) || pageText(p).toLowerCase().includes(e.name.toLowerCase()),
    );
    if (!shown) {
      findings.push({ level: "error", rule: "pending-entry-absent", message: `pending entry "${e.id}" is not shown on any benchmark page`, text: e.name });
    } else if (!benchPages.some((p) => p.data.benchmarkRows.some((r) => r.id === e.id))) {
      findings.push({ level: "warn", rule: "benchmark-unmarked", message: `entry "${e.id}" is shown but not marked with data-benchmark-id; its pending status cannot be checked exactly`, text: e.name });
    }
  }
  findings.push({ level: "info", rule: "pending-entries", message: `${pending.length} of ${results.entries.length} entries in ${EVALS_RESULTS} are pending` });
  return findings;
}
