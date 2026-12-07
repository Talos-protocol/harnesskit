/**
 * Deterministic Okapi BM25 (k1 = 1.2, b = 0.75) over a small in-process corpus.
 *
 * Determinism: query terms are de-duplicated and scored in sorted order, so the
 * floating-point sums are identical across runs; equal scores break by id.
 */

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it", "of", "on", "or",
  "that", "the", "this", "to", "was", "were", "with",
]);

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(raw);
  }
  return out;
}

export type Bm25Hit = { id: string; score: number };

type Doc = { tf: Map<string, number>; len: number };

export type Bm25Json = { docs: Array<[string, string[]]> };

export class Bm25Index {
  private readonly docs = new Map<string, Doc>();
  private readonly df = new Map<string, number>();
  private readonly tokens = new Map<string, string[]>();
  private totalLen = 0;
  private readonly k1 = 1.2;
  private readonly b = 0.75;

  get size(): number {
    return this.docs.size;
  }

  add(id: string, text: string): void {
    this.addTokens(id, tokenize(text));
  }

  remove(id: string): void {
    const doc = this.docs.get(id);
    if (!doc) return;
    for (const term of doc.tf.keys()) {
      const n = (this.df.get(term) ?? 1) - 1;
      if (n <= 0) this.df.delete(term);
      else this.df.set(term, n);
    }
    this.totalLen -= doc.len;
    this.docs.delete(id);
    this.tokens.delete(id);
  }

  search(query: string, k: number): Bm25Hit[] {
    const terms = [...new Set(tokenize(query))].sort();
    if (terms.length === 0 || this.docs.size === 0 || k <= 0) return [];
    const n = this.docs.size;
    const avg = this.totalLen / n || 1;
    const hits: Bm25Hit[] = [];
    for (const [id, doc] of this.docs) {
      let score = 0;
      for (const term of terms) {
        const f = doc.tf.get(term);
        if (!f) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * (f * (this.k1 + 1))) / (f + this.k1 * (1 - this.b + (this.b * doc.len) / avg));
      }
      if (score > 0) hits.push({ id, score });
    }
    hits.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    return hits.slice(0, k);
  }

  toJSON(): Bm25Json {
    return { docs: [...this.tokens.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) };
  }

  static fromJSON(json: Bm25Json): Bm25Index {
    const idx = new Bm25Index();
    for (const [id, toks] of json.docs) idx.addTokens(id, toks);
    return idx;
  }

  private addTokens(id: string, toks: string[]): void {
    this.remove(id);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const term of tf.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    this.docs.set(id, { tf, len: toks.length });
    this.tokens.set(id, toks);
    this.totalLen += toks.length;
  }
}
