import { hash } from "../../core/jcs.ts";

/**
 * Bug Triage P0: error fingerprint and observability anchors
 * (design doc 05-harnesses/bug-triage.md §3.1).
 */

export type Frame = { fn: string; file: string };
export type Fingerprint = {
  error_type: string | null;
  message_template: string | null;
  frames: Frame[];
  hash: string | null;
};
export type Anchors = { trace_ids: string[]; timestamps: string[]; versions: string[] };

const JS_FRAME = /^\s*at\s+(?:(?<fn>[\w$.<>\[\] ]+?)\s+\()?(?<file>[^():\s]+):\d+(?::\d+)?\)?\s*$/;
const PY_FRAME = /^\s*File "(?<file>[^"]+)", line \d+, in (?<fn>[\w<>]+)/;
const ERROR_LINE = /^(?<type>[A-Z][\w.]*(?:Error|Exception|Panic|Fault))\s*:\s*(?<msg>.*)$/m;

/** Replace volatile literals so the same failure always has the same template. */
export function templateOf(message: string): string {
  return message
    .replace(/"[^"]*"|'[^']*'/g, "<str>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .trim();
}

export function fingerprint(text: string, maxFrames = 5): Fingerprint {
  const err = ERROR_LINE.exec(text);
  const frames: Frame[] = [];
  for (const line of text.split("\n")) {
    const m = JS_FRAME.exec(line) ?? PY_FRAME.exec(line);
    if (!m?.groups) continue;
    const file = m.groups["file"]!.replace(/^.*?(?=(src|lib|app|pkg)\/)/, "");
    if (/node_modules|site-packages|node:internal|^internal\//.test(file)) continue; // in-app frames only
    frames.push({ fn: (m.groups["fn"] ?? "<anonymous>").trim(), file });
    if (frames.length >= maxFrames) break;
  }
  const error_type = err?.groups?.["type"] ?? null;
  const message_template = err?.groups?.["msg"] !== undefined ? templateOf(err.groups["msg"]!) : null;
  const has = error_type !== null || frames.length > 0;
  return { error_type, message_template, frames, hash: has ? hash({ error_type, message_template, frames }).slice(0, 16) : null };
}

export function anchors(text: string): Anchors {
  const uniq = (xs: string[]) => [...new Set(xs)];
  return {
    trace_ids: uniq(text.match(/\b[0-9a-f]{32}\b/g) ?? []),
    timestamps: uniq(text.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g) ?? []),
    versions: uniq(text.match(/\bv?\d+\.\d+\.\d+(?:-[\w.]+)?\b/g) ?? []),
  };
}

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length > 2));

function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Duplicate-candidate score: fingerprint overlap dominates; text similarity breaks ties. */
export function similarity(a: { fp: Fingerprint; text: string }, b: { fp: Fingerprint; text: string }): number {
  if (a.fp.hash && a.fp.hash === b.fp.hash) return 1;
  const frames = (f: Fingerprint) => new Set(f.frames.map((x) => `${x.fn}@${x.file}`));
  const sameError = a.fp.error_type !== null && a.fp.error_type === b.fp.error_type && a.fp.message_template === b.fp.message_template ? 1 : 0;
  return 0.45 * jaccard(frames(a.fp), frames(b.fp)) + 0.25 * sameError + 0.3 * jaccard(tokens(a.text), tokens(b.text));
}
