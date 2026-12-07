import { hash } from "../../core/jcs.ts";

/**
 * Bug Triage P0/P2: error fingerprint, observability anchors and duplicate
 * scoring (design doc 05-harnesses/bug-triage.md §3.1–3.2).
 *
 * Everything here is deterministic and dependency-free. The score only picks
 * candidates for the model adjudicator; it never closes an issue by itself.
 */

export type Frame = { fn: string; file: string };
export type Fingerprint = {
  error_type: string | null;
  /** Message with volatile literals removed; identifiers that distinguish defects (`reading 'total'`) are kept. */
  message_template: string | null;
  frames: Frame[];
  /** Exact-signature hash. Null without in-app frames: a frame-less error is not specific enough to hash. */
  hash: string | null;
};
export type Anchors = { trace_ids: string[]; timestamps: string[]; versions: string[] };

const JS_FRAME = /^\s*at\s+(?:(?<fn>[\w$.<>\[\] ]+?)\s+\()?(?<file>(?:[a-z][\w+.-]*:\/\/\/?)?[^():\s]+):\d+(?::\d+)?\)?\s*$/;
const PY_FRAME = /^\s*File "(?<file>[^"]+)", line \d+, in (?<fn>[\w<>]+)/;
const PY_TRACEBACK = /^\s*Traceback \(most recent call last\):?\s*$/;
const ERROR_LINE = /^(?<type>(?:[A-Z][\w.]*)?(?:Error|Exception|Panic|Fault))\s*:\s*(?<msg>.*)$/m;

/** Words that, right before a quoted identifier, mark it as the thing that broke (a property, key, module …). */
const IDENT_CONTEXT = /\b(?:reading|setting|property|properties|attribute|key|field|column|member|method|function|module|named|variable)\s*[(]?\s*$/i;
const IDENT = /^[A-Za-z_$][\w$]{0,63}$/;

/**
 * Replace volatile literals so the same failure always has the same template.
 * With `keepIdentifiers`, a quoted identifier that names the failing property,
 * key or module is kept: `reading 'total'` and `reading 'name'` are different bugs.
 */
export function templateOf(message: string, opts: { keepIdentifiers?: boolean } = {}): string {
  return message
    .replace(/"[^"]*"|'[^']*'/g, (lit: string, offset: number, whole: string) => {
      const inner = lit.slice(1, -1);
      if (opts.keepIdentifiers && IDENT.test(inner) && (IDENT_CONTEXT.test(whole.slice(0, offset)) || whole.trim() === lit)) return `'${inner}'`;
      return "<str>";
    })
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d+(?:\.\d+)?/g, "<n>") // also `3000ms` → `<n>ms`
    .trim();
}

/** A template with its kept identifiers blanked: equal skeletons + different identifiers = different defects. */
const skeleton = (template: string) => template.replace(/'[A-Za-z_$][\w$]*'/g, "<str>");

function parseFrames(text: string, maxFrames: number): Frame[] {
  const frames: Frame[] = [];
  for (const line of text.split("\n")) {
    const m = JS_FRAME.exec(line) ?? PY_FRAME.exec(line);
    if (!m?.groups) continue;
    const file = m.groups["file"]!.replace(/^[a-z][\w+.-]*:\/\/\/?/, "").replace(/^.*?(?=(src|lib|app|pkg)\/)/, "");
    if (/node_modules|site-packages|node:internal|^internal\//.test(file)) continue; // in-app frames only
    frames.push({ fn: (m.groups["fn"] ?? "<anonymous>").trim(), file });
    if (frames.length >= maxFrames) break;
  }
  return frames;
}

/** Comparison key for a frame: function name without runtime prefixes, and the last two path segments. */
const fnKey = (fn: string) => fn.replace(/^(?:async|new)\s+/, "").replace(/^(?:Object|Module)\./, "");
const fileKey = (file: string) => file.replace(/^\.\//, "").split("/").slice(-2).join("/");
const frameKey = (f: Frame) => `${fnKey(f.fn)}@${fileKey(f.file)}`;

export function fingerprint(text: string, maxFrames = 5): Fingerprint {
  const err = ERROR_LINE.exec(text);
  const frames = parseFrames(text, maxFrames);
  const error_type = err?.groups?.["type"] ?? null;
  const message_template = err?.groups?.["msg"] !== undefined ? templateOf(err.groups["msg"]!, { keepIdentifiers: true }) : null;
  return {
    error_type,
    message_template,
    frames,
    hash: frames.length > 0 ? hash({ error_type, message_template, frames: frames.map(frameKey) }).slice(0, 16) : null,
  };
}

export function anchors(text: string): Anchors {
  const uniq = (xs: string[]) => [...new Set(xs)];
  return {
    trace_ids: uniq(text.match(/\b[0-9a-f]{32}\b/g) ?? []),
    timestamps: uniq(text.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g) ?? []),
    versions: uniq(text.match(/\bv?\d+\.\d+\.\d+(?:-[\w.]+)?\b/g) ?? []),
  };
}

/* ------------------------------ text similarity ----------------------------- */

// prettier-ignore
const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "has", "have", "her", "his", "its", "our", "out", "she", "was", "were", "who", "why", "how", "what", "when", "where", "which", "with", "this", "that", "these", "those", "then", "than", "them", "they", "there", "their", "from", "into", "onto", "about", "after", "before", "again", "also", "just", "only", "very", "too", "some", "such", "each", "every", "both", "more", "most", "other", "same", "own", "will", "would", "should", "could", "does", "did", "doing", "done", "been", "being", "get", "got", "gets", "getting", "one", "two", "now", "here", "over", "under", "while", "because", "until", "via", "per", "yet", "still", "even", "ever", "never", "always", "sometimes", "please", "thanks", "thank", "hello", "seem", "seems", "seen", "see", "saw", "like", "use", "using", "used", "user", "users", "issue", "bug", "problem", "happen", "happens", "happened", "happening", "anyone", "someone", "something", "anything", "nothing", "way", "whole", "cannot", "can't", "don't", "doesn't", "won't", "isn't", "i'm", "it's", "when", "whenever", "without", "within",
]);

function stem(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith("ed")) return t.slice(0, -2);
  if (t.length > 4 && /(?:s|x|z|ch|sh)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

/**
 * Content terms of an issue: prose and error text (frame lines removed, their
 * function names kept), camelCase split, lower-cased, stopwords and tokens
 * with digits dropped, lightly stemmed.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  const add = (chunk: string) => {
    for (const raw of chunk.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9']+/)) {
      const t = raw.replace(/^'+|'+$/g, "");
      if (t.length <= 2 || /\d/.test(t) || STOPWORDS.has(t)) continue;
      const s = stem(t.replace(/'/g, ""));
      if (s.length > 2 && !STOPWORDS.has(s)) out.push(s);
    }
  };
  for (const line of text.split("\n")) {
    if (PY_TRACEBACK.test(line)) continue;
    const m = JS_FRAME.exec(line) ?? PY_FRAME.exec(line);
    if (m?.groups) add(fnKey(m.groups["fn"] ?? ""));
    else add(line);
  }
  return out;
}

/** Document frequencies over a pool of issue texts (the tracker), for IDF weighting. */
export type TextCorpus = { docs: number; df: Map<string, number> };

export function textCorpus(texts: string[]): TextCorpus {
  const df = new Map<string, number>();
  for (const t of texts) for (const term of new Set(terms(t))) df.set(term, (df.get(term) ?? 0) + 1);
  return { docs: texts.length, df };
}

/** BM25-style IDF; without a corpus every term weighs the same. */
function idf(corpus: TextCorpus | undefined, term: string): number {
  if (!corpus || corpus.docs === 0) return 1;
  const df = corpus.df.get(term) ?? 0;
  return Math.log(1 + (corpus.docs - df + 0.5) / (df + 0.5));
}

function vector(text: string, corpus: TextCorpus | undefined): Map<string, number> {
  const tf = new Map<string, number>();
  for (const t of terms(text)) tf.set(t, (tf.get(t) ?? 0) + 1);
  const v = new Map<string, number>();
  for (const [t, n] of tf) v.set(t, (1 + Math.log(n)) * idf(corpus, t));
  return v;
}

/** Cosine similarity of sublinear-TF × IDF vectors, in [0, 1]. */
export function textSimilarity(a: string, b: string, corpus?: TextCorpus): number {
  const va = vector(a, corpus);
  const vb = vector(b, corpus);
  let dot = 0;
  for (const [t, w] of va) dot += w * (vb.get(t) ?? 0);
  const norm = (v: Map<string, number>) => Math.sqrt([...v.values()].reduce((s, w) => s + w * w, 0));
  const d = norm(va) * norm(vb);
  return d === 0 ? 0 : dot / d;
}

/* ------------------------------ duplicate score ----------------------------- */

function frameMatch(x: Frame, y: Frame): number {
  if (frameKey(x) === frameKey(y)) return 1;
  if (fileKey(x.file) !== fileKey(y.file)) return 0;
  const fx = fnKey(x.fn).toLowerCase();
  const fy = fnKey(y.fn).toLowerCase();
  return fx.startsWith(fy) || fy.startsWith(fx) ? 0.5 : 0; // renamed in place: summarize → summarizeRows
}

/** Symmetric, top-weighted frame overlap in [0, 1]: the top frame counts most. */
export function frameSimilarity(a: Frame[], b: Frame[]): number {
  const side = (xs: Frame[], ys: Frame[]) => xs.reduce((s, x, i) => s + Math.max(0, ...ys.map((y) => frameMatch(x, y))) / (i + 1), 0);
  const weight = (xs: Frame[]) => xs.reduce((s, _x, i) => s + 1 / (i + 1), 0);
  const w = weight(a) + weight(b);
  return w === 0 ? 0 : (side(a, b) + side(b, a)) / w;
}

/** Same error? Null when either side has no error line. Same message shape with a different identifier is a contradiction (0). */
function errorSimilarity(a: Fingerprint, b: Fingerprint): number | null {
  if (a.error_type === null || b.error_type === null) return null;
  if (a.error_type !== b.error_type) return 0;
  const ta = a.message_template ?? "";
  const tb = b.message_template ?? "";
  if (ta === tb) return 1;
  if (skeleton(ta) === skeleton(tb)) return 0;
  const words = (s: string) => new Set(s.toLowerCase().split(/\s+/).filter(Boolean));
  return 0.5 * jaccard(words(ta), words(tb));
}

function jaccard<T>(a: Set<T>, b: Set<T>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Without frame overlap or a shared trace id, text alone never reaches the auto-duplicate range. */
export const TEXT_ONLY_CAP = 0.8;

export type ScoredIssue = { fp: Fingerprint; text: string };

/**
 * Duplicate-candidate score in [0, 1]. A weighted mean over the signals both
 * sides actually have: frames (0.45), error type + template (0.25), and
 * IDF-weighted text (0.3). When neither side has frames or an error line, text
 * carries the whole score. Shared trace ids (same request) and release
 * versions raise it. Pass a `corpus` built over the tracker pool for IDF.
 */
export function similarity(a: ScoredIssue, b: ScoredIssue, corpus?: TextCorpus): number {
  if (a.fp.hash && a.fp.hash === b.fp.hash) return 1;
  const parts: [weight: number, value: number][] = [];
  const frames = a.fp.frames.length > 0 && b.fp.frames.length > 0 ? frameSimilarity(a.fp.frames, b.fp.frames) : null;
  if (frames !== null) parts.push([0.45, frames]);
  const error = errorSimilarity(a.fp, b.fp);
  // The same message from unrelated code (disjoint in-app frames) is weak evidence: generic messages recur.
  if (error !== null) parts.push([0.25, frames === 0 ? error * 0.5 : error]);
  // When both error lines are compared above, text compares only what else the reporters wrote (no double counting).
  const prose = (t: string) => (error === null ? t : t.replace(ERROR_LINE, ""));
  parts.push([0.3, textSimilarity(prose(a.text), prose(b.text), corpus)]);
  let score = parts.reduce((s, [w, v]) => s + w * v, 0) / parts.reduce((s, [w]) => s + w, 0);

  const aa = anchors(a.text);
  const ab = anchors(b.text);
  const sharedTrace = aa.trace_ids.some((t) => ab.trace_ids.includes(t));
  if (sharedTrace) score = 1 - (1 - score) * 0.3;
  else if (aa.versions.some((v) => ab.versions.includes(v))) score = 1 - (1 - score) * 0.9;

  if (!sharedTrace && !((frames ?? 0) > 0)) score = Math.min(score, TEXT_ONLY_CAP);
  return Math.min(1, Math.max(0, score));
}
