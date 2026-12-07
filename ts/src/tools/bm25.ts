/**
 * Deterministic BM25 over a small static corpus (tool specs). Pure: same
 * documents and query give the same ranking, ties broken by id.
 */

const STOP = new Set(
  "a an and any are as at be by can do does for from has have how i if in into is it its me my of on or our so some that the their them then there this to up use using want was we what when where which while who will with you your".split(" "),
);

/** Lowercase, split on non-alphanumerics, drop stopwords, light suffix stemming. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

export function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("ing") && w.length > 5) return undouble(w.slice(0, -3));
  if (w.endsWith("ed") && w.length > 4) return undouble(w.slice(0, -2));
  if (w.endsWith("es") && /(ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  return w;
}

/** "running" -> "runn" -> "run"; "committed" -> "committ" -> "commit". */
function undouble(w: string): string {
  return w.length > 2 && w[w.length - 1] === w[w.length - 2] && !/[aeiouls]/.test(w[w.length - 1]!) ? w.slice(0, -1) : w;
}

export type Bm25Doc = { id: string; fields: Array<{ text: string; weight: number }> };
export type Bm25Hit = { id: string; score: number };

export class Bm25Index {
  readonly k1: number;
  readonly b: number;
  private readonly docs: Array<{ id: string; tf: Map<string, number>; len: number }>;
  private readonly df = new Map<string, number>();
  private readonly avgLen: number;

  constructor(docs: Bm25Doc[], opts: { k1?: number; b?: number } = {}) {
    this.k1 = opts.k1 ?? 1.2;
    this.b = opts.b ?? 0.75;
    this.docs = docs.map((d) => {
      const tf = new Map<string, number>();
      let len = 0;
      for (const f of d.fields) {
        for (const tok of tokenize(f.text)) {
          tf.set(tok, (tf.get(tok) ?? 0) + f.weight);
          len += f.weight;
        }
      }
      for (const tok of tf.keys()) this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
      return { id: d.id, tf, len };
    });
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, k = 5): Bm25Hit[] {
    const terms = [...new Set(tokenize(query))];
    const n = this.docs.length;
    const hits: Bm25Hit[] = [];
    for (const d of this.docs) {
      let score = 0;
      for (const term of terms) {
        const f = d.tf.get(term);
        if (!f) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.len) / (this.avgLen || 1)));
      }
      if (score > 0) hits.push({ id: d.id, score });
    }
    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return hits.slice(0, k);
  }
}
