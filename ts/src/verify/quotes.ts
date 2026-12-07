/**
 * Quote verification (verify, gate `research.quotes`): a quote counts as
 * evidence only if it appears verbatim in the source it names and shares
 * enough of the claim's content to be about it. Moved from the research
 * recipe, which re-exports it.
 */

/** A quoted passage and the URL it is quoted from. */
export type Evidence = { url: string; quote: string };

/** A fetched source document (the research recipe's `Document` is one). */
export type SourceDocument<T extends string = string> = { url: string; text: string; type: T; publisher?: string };

/** Anything that can fetch a source by URL (the research recipe's `SourceProvider` is one). */
export type DocumentSource<T extends string = string> = { fetch(url: string): Promise<SourceDocument<T> | null> };

/** A verified source: what a claim records about where its evidence came from. */
export type VerifiedSource<T extends string = string> = { url: string; type: T; publisher?: string };

/**
 * Normalize text for verbatim matching. Only case, whitespace and typography
 * change: curly quotes, primes and guillemets become straight quotes; hyphen,
 * en/em dash and minus variants become `-` (spaces around a dash, and a spaced
 * `--`, are dropped); the ellipsis character becomes `...`; non-breaking and
 * other Unicode spaces become one space; zero-width characters and soft hyphens
 * are removed. Letters and digits are never added, removed or reordered, so a
 * changed, added or missing word still fails to match.
 */
export function normalizeForMatch(s: string): string {
  return typography(s)
    .replace(/ ?-+ ?/g, "-")
    .toLowerCase()
    .trim();
}

/** Case-preserving part of `normalizeForMatch`. */
function typography(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[​-‍⁠﻿­]/g, "")
    .replace(/[‘’‚‛′ʼ]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−﹘﹣－]/g, "-")
    .replace(/…/g, "...")
    .replace(/\s+/g, " ");
}

/** A quote as the model typed it: also ignore wrapping quote marks and trailing sentence punctuation. */
const normalizeQuote = (q: string) => normalizeForMatch(q).replace(/^["']+|["']+$/g, "").replace(/[.,;:!?]+$/, "").trim();

/**
 * Check a finding's evidence: every quote must appear verbatim (modulo case,
 * whitespace and typography; see `normalizeForMatch`) in the source it names.
 * With `claim`, the quotes must also be lexically relevant to it (see
 * `relevanceProblem`). Returns the first problem, or the verified sources.
 */
export async function verifyEvidence<T extends string = string>(provider: DocumentSource<T>, evidence: Evidence[], claim?: string): Promise<{ problem: string | null; sources: VerifiedSource<T>[] }> {
  const sources: VerifiedSource<T>[] = [];
  let problem: string | null = evidence.length === 0 ? "no evidence" : null;
  for (const e of evidence) {
    const doc = await provider.fetch(e.url);
    const quote = normalizeQuote(e.quote);
    if (!doc) problem = `source not found: ${e.url}`;
    else if (quote === "") problem = `empty quote for ${e.url}`;
    else if (!normalizeForMatch(doc.text).includes(quote)) problem = `quote not found verbatim in ${e.url}`;
    else sources.push({ url: doc.url, type: doc.type, ...(doc.publisher ? { publisher: doc.publisher } : {}) });
    if (problem) break;
  }
  if (!problem && claim !== undefined) problem = relevanceProblem(claim, evidence.map((e) => e.quote));
  return { problem, sources: problem ? [] : sources };
}

// ── Claim relevance (deterministic, lexical) ────────────────────────────────
// A verbatim quote can still be about something else. This is a floor, not
// entailment: it rejects quotes that share almost nothing with the claim. It
// cannot see contradictions, overgeneralizations or a wrong version that reuse
// the quote's words; that needs a model judge, which is not built.
//
// There is deliberately no coverage ratio: interpretive claims legitimately add
// words the quote lacks ("..., which is a measurement, not a commitment" over
// "Our status page shows 99.99% uptime this quarter." shares 3 of 11 terms).

/** Minimum number of the claim's distinct content terms that must appear in its quotes. */
export const RELEVANCE_MIN_SHARED_TERMS = 2;

const STOPWORDS = new Set(
  ("a an the and or but if then than of in on at to for from by with as into onto over under about after before between through during " +
    "is are was were be been being am do does did has have had having will would shall should can could may might must " +
    "it its this that these those there here which who whom whose what when where why how i we you he she they them their our your his her my me us " +
    "also just only very more most less least such so too up down out off again once all any both each few other some own same now per via " +
    "around approximately roughly nearly almost").split(" "),
);
// Negations are content ("no events are stored" vs "events are stored") and are
// kept unstemmed in their own namespace so that e.g. "notes" never becomes "not".
const NEGATIONS = new Set(["no", "not", "never", "none", "nor", "without", "cannot"]);

/** A crude suffix stripper: enough to equate stored/stores/store and caused/cause, not a full stemmer. */
function stem(w: string): string {
  if (NEGATIONS.has(w)) return `!${w}`;
  let s = w;
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith("ing") && s.length > 5) s = s.slice(0, -3);
  else if (s.endsWith("ed") && s.length > 4) s = s.slice(0, -2);
  else if (/(?:s|x|z|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(?:ss|us|is)$/.test(s) && s.length > 3) s = s.slice(0, -1);
  if (/([b-df-hj-np-rtv-z])\1$/.test(s) && !/(?:ss|ll|zz)$/.test(s)) s = s.slice(0, -1);
  if (s.endsWith("e") && s.length > 3) s = s.slice(0, -1);
  return s;
}

type Term = { term: string; word: string; anchor: boolean };

/**
 * Content terms of a text: stemmed words that are not stopwords, and numbers
 * (thousands separators dropped). Anchors are numbers and named entities:
 * words capitalized mid-sentence, or acronyms (`TLS`, `MiB`) anywhere.
 */
export function contentTerms(text: string): Term[] {
  const out: Term[] = [];
  const t = typography(text);
  let sentenceStart = true;
  let last = 0;
  for (const m of t.matchAll(/(\d+(?:[.,:/-]\d+)*)|(\p{L}[\p{L}\p{N}]*)/gu)) {
    if (/[.!?]["')\]]*\s*$/.test(t.slice(last, m.index))) sentenceStart = true;
    last = m.index + m[0].length;
    if (m[1]) out.push({ term: m[1].replace(/,(?=\d{3}(?!\d))/g, ""), word: m[1], anchor: true });
    else {
      const w = m[2]!;
      const lower = w.toLowerCase();
      const acronym = /\p{Lu}/u.test(w.slice(1)); // TLS, MiB, iOS
      if (w.length > 1 && !STOPWORDS.has(lower)) out.push({ term: acronym ? lower : stem(lower), word: w, anchor: acronym || (/^\p{Lu}/u.test(w) && !sentenceStart) });
    }
    sentenceStart = false;
  }
  return out;
}

/**
 * Lexical relevance floor for a claim and its quotes. Fails when
 * - the claim names numbers or named entities and none of them appear in the
 *   quotes (a quote about other figures or other things), or
 * - fewer than RELEVANCE_MIN_SHARED_TERMS of the claim's distinct content terms
 *   (all of them, for a claim with fewer) appear in the quotes.
 * Returns the problem, or null. A claim with no content terms passes.
 */
export function relevanceProblem(claim: string, quotes: string[]): string | null {
  const terms = new Map<string, Term>();
  for (const t of contentTerms(claim)) {
    const prev = terms.get(t.term);
    terms.set(t.term, prev ? { ...prev, anchor: prev.anchor || t.anchor } : t);
  }
  if (terms.size === 0) return null;
  const quoted = new Set(quotes.flatMap((q) => contentTerms(q).map((t) => t.term)));
  const all = [...terms.values()];
  const anchors = all.filter((t) => t.anchor);
  if (anchors.length && !anchors.some((t) => quoted.has(t.term)))
    return `quotes not relevant to the claim: none of its numbers or names (${anchors.map((t) => t.word).join(", ")}) appear in the quoted text`;
  const shared = all.filter((t) => quoted.has(t.term));
  const need = Math.min(RELEVANCE_MIN_SHARED_TERMS, terms.size);
  if (shared.length < need)
    return `quotes not relevant to the claim: ${shared.length} of its ${terms.size} content words appear in the quoted text (need ${need}); missing: ${all.filter((t) => !quoted.has(t.term)).map((t) => t.word).join(", ")}`;
  return null;
}

