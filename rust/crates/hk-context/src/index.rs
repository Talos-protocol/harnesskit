//! BM25 (Okapi, k1 = 1.2, b = 0.75) over interned terms.
//!
//! Determinism: query terms are scored in the order of their strings (not their ids), each
//! document's score is accumulated in that order in `f64`, and ties are broken by document index,
//! which the engine assigns in path order. Two indexes built from the same documents therefore
//! rank identically even if their interners assigned different ids.

/// A document: its terms with counts.
pub(crate) type TermCounts = [(u32, u32)];

#[derive(Debug, Default)]
pub(crate) struct Bm25 {
    /// Postings by term id: (document, term frequency), in document order.
    postings: Vec<Vec<(u32, f32)>>,
    doc_len: Vec<f32>,
    avg_len: f64,
}

const K1: f64 = 1.2;
const B: f64 = 0.75;

impl Bm25 {
    /// Build from documents in index order. `vocab` is the number of term ids in use.
    pub(crate) fn build<'a>(docs: impl Iterator<Item = &'a TermCounts>, vocab: usize) -> Bm25 {
        let mut postings: Vec<Vec<(u32, f32)>> = vec![Vec::new(); vocab];
        let mut doc_len = Vec::new();
        for (d, terms) in docs.enumerate() {
            let mut len = 0u64;
            for &(t, c) in terms {
                postings[t as usize].push((d as u32, c as f32));
                len += u64::from(c);
            }
            doc_len.push(len as f32);
        }
        let avg_len = if doc_len.is_empty() {
            0.0
        } else {
            doc_len.iter().map(|&l| f64::from(l)).sum::<f64>() / doc_len.len() as f64
        };
        Bm25 {
            postings,
            doc_len,
            avg_len,
        }
    }

    /// Number of documents.
    pub(crate) fn len(&self) -> usize {
        self.doc_len.len()
    }

    /// Score documents for `query` and return the best `k` as (score, doc), best first.
    /// `query` holds (term string, term id) pairs; duplicates are ignored.
    pub(crate) fn search(&self, query: &[(String, u32)], k: usize) -> Vec<(f64, u32)> {
        let n = self.len();
        if n == 0 || k == 0 {
            return Vec::new();
        }
        let mut q: Vec<&(String, u32)> = query.iter().collect();
        q.sort_by(|a, b| a.0.cmp(&b.0));
        q.dedup_by(|a, b| a.0 == b.0);
        let mut score = vec![0f64; n];
        let mut touched: Vec<u32> = Vec::new();
        for (_, t) in q {
            let Some(p) = self.postings.get(*t as usize) else {
                continue;
            };
            if p.is_empty() {
                continue;
            }
            let df = p.len() as f64;
            let idf = (1.0 + (n as f64 - df + 0.5) / (df + 0.5)).ln();
            for &(d, tf) in p {
                let tf = f64::from(tf);
                let len = f64::from(self.doc_len[d as usize]);
                let norm = if self.avg_len > 0.0 {
                    1.0 - B + B * len / self.avg_len
                } else {
                    1.0
                };
                if score[d as usize] == 0.0 {
                    touched.push(d);
                }
                score[d as usize] += idf * tf * (K1 + 1.0) / (tf + K1 * norm);
            }
        }
        let mut hits: Vec<(f64, u32)> = touched
            .into_iter()
            .map(|d| (score[d as usize], d))
            .filter(|(s, _)| *s > 0.0)
            .collect();
        let cmp = |a: &(f64, u32), b: &(f64, u32)| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1));
        if hits.len() > k {
            hits.select_nth_unstable_by(k - 1, cmp);
            hits.truncate(k);
        }
        hits.sort_by(cmp);
        hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(terms: &[(&str, u32)]) -> Vec<(String, u32)> {
        terms.iter().map(|(s, i)| (s.to_string(), *i)).collect()
    }

    #[test]
    fn ranks_rare_terms_higher_and_breaks_ties_by_doc() {
        // term 0 = "common" (in every doc), term 1 = "rare" (doc 2 only)
        let docs: Vec<Vec<(u32, u32)>> = vec![
            vec![(0, 1)],
            vec![(0, 1)],
            vec![(0, 1), (1, 1)],
            vec![(0, 1)],
        ];
        let idx = Bm25::build(docs.iter().map(|d| d.as_slice()), 2);
        let hits = idx.search(&q(&[("rare", 1), ("common", 0)]), 10);
        assert_eq!(hits[0].1, 2);
        let rest: Vec<u32> = hits[1..].iter().map(|h| h.1).collect();
        assert_eq!(rest, vec![0, 1, 3], "equal scores keep document order");
        assert_eq!(idx.search(&q(&[("common", 0)]), 2).len(), 2);
    }

    #[test]
    fn result_does_not_depend_on_term_ids_or_query_order() {
        let a: Vec<Vec<(u32, u32)>> = vec![vec![(0, 2), (1, 1)], vec![(1, 3)]];
        let b: Vec<Vec<(u32, u32)>> = vec![vec![(1, 2), (0, 1)], vec![(0, 3)]]; // same docs, ids swapped
        let ia = Bm25::build(a.iter().map(|d| d.as_slice()), 2);
        let ib = Bm25::build(b.iter().map(|d| d.as_slice()), 2);
        let ra = ia.search(&q(&[("x", 0), ("y", 1)]), 5);
        let rb = ib.search(&q(&[("y", 0), ("x", 1)]), 5);
        assert_eq!(ra, rb);
    }

    #[test]
    fn empty_index_and_unknown_terms() {
        let idx = Bm25::build(std::iter::empty(), 0);
        assert!(idx.search(&q(&[("x", 0)]), 5).is_empty());
        let docs: Vec<Vec<(u32, u32)>> = vec![vec![(0, 1)]];
        let idx = Bm25::build(docs.iter().map(|d| d.as_slice()), 1);
        assert!(idx.search(&q(&[("nope", 7)]), 5).is_empty());
    }
}
