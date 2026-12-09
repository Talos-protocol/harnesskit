# 24 — Evidence engine: text context management for multi-hop work

Status: **Engine built; research `evidence` strategy built and measured: no significant lift yet** (2026-12-09) · Covers: `rust/crates/hk-evidence`, `hk-engine` (`evidence.*`), `ts/src/engine` (`ws.evidence`), `python/src/harnesskit/engine` (`ws.evidence`), `evals/research/evidence_retrieval.py` · Builds on: doc 20 (context engine), doc 21 (memory engine), doc 23 (release evals)

## 1. Why

The release-1 run (doc 23) put the research harness 8.8 points below the plain loop on a
MuSiQue holdout. The trajectories show why:
- **Reading.** The harness opened 2.7 of 20 paragraphs per question.
  - When every supporting paragraph was read, it was right 73% of the time.
  - When one was never seen, 10%.
- **Search.** The search tool counted query words a paragraph contains.
- **Stopping.** The stop rule ended runs after 8 steps.
- **Hops.** Queries paraphrased the whole question. A later hop's paragraph rarely shares words with
  the question. In the worked example, "Jerusalem" (the bridge to Al-Aqsa) is not in the question.

The fix is general, not MuSiQue-specific: find evidence hop by hop with the answers carried
forward, link passages through the things they name, and let the code, not the model, decide
when a sub-question is answered. The engine provides those parts. The research recipe wires
them in (§6).

## 2. What it is

`hk-evidence` is a Rust crate served by the same daemon as the context and memory engines. Like
them, it calls no model.

| Part | What it does |
|---|---|
| Corpus | Documents split into passages of about 120 words or less (paragraphs, then sentence groups). Passage ids are `<url>#<n>`. Each passage is linked to the entities it names: capitalized runs, quoted names, identifiers, the document title, and the parts of compound names, so "Old City of Jerusalem" also names "Jerusalem". Adding is idempotent by URL. |
| Search | BM25 over passages, with the title indexed with every passage. It is fused (reciprocal rank) with personalized PageRank over the passage–entity graph (HippoRAG). The walk is seeded by the query's entities, the **carried** answers of earlier hops (weight 2), passages already read, and the best lexical hits. Results can be limited to unread passages. |
| Bridges | Unread passages that share an entity with given passages. Each scores 1/df per shared entity, optionally fused with relevance to the sub-question in focus: the next hop, found from the evidence instead of the query. |
| Register | Sub-questions with dependencies and these rules: a sub-question resolves only with an answer **and evidence that exists and was read**; it retires only with a reason and evidence; it reopens only explicitly, which also reopens its dependents and keeps the old answers as notes. `next()` names the sub-question to work on, the answers to carry, and the ready query. The answer is due only when nothing is open (ExecutionRAG). The register is a pure state machine, so a journaled harness replays it exactly. |
| Pack | What the model should see within a token budget: the register, the read evidence for the active sub-question, and the best unread candidates for it. |

**API** (`evidence.*` over JSON-RPC; `ws.evidence` in TypeScript and Python):
- `add`, `search`, `read`, `bridges`, `register`, `pack`, `stats`, `drop`.
- Error codes: `-32006` for an unknown passage or collection; `-32007` for a register rule
  broken, with the message naming the rule.

## 3. Worked example (tests in `rust/crates/hk-evidence/tests/evidence.rs`)

MuSiQue `3hop1__106042_64399_53006`: "What is the great mosque constructed at the site of the old
temple in the city originating christianity in Rome, Egypt, Judea and the country for
Vasilopita?" The answer is Al-Aqsa Mosque, in three hops: Vasilopita → Greece; Christianity spread from
Jerusalem; the mosque on the temple site in Jerusalem.

| Search for | Al-Aqsa's rank |
|---|---|
| The whole question | Not first: Israel, Rosetta Stone and Hellenistic decoys come first |
| Hop 3 with "Jerusalem" carried | **1st** |

- **Register.** It refuses "Greece" until the Vasilopita paragraph has been read, carries Greece
  into hop 2 and Jerusalem into hop 3, and says the answer is due only after hop 3 resolves.
- **Pack.** For hop 3 it lists Al-Aqsa as the first unread candidate.

## 4. Measured: retrieval with no model, all 2,417 MuSiQue-Ans dev questions

`python3 evals/research/evidence_retrieval.py <musique_ans_v1.0_dev.jsonl>` runs on the pinned raw
file, which keeps the gold decompositions. Results are in
`evals/research/results/evidence-retrieval-musique-dev.json`.

| Every supporting paragraph in the top 8 | Current search tool | Evidence engine |
|---|---|---|
| 2-hop (1,252) | 27.9% | **53.6%** |
| 3-hop (760) | 6.4% | **33.2%** |
| 4-hop (405) | 2.7% | **15.3%** |
| All | 16.9% | **40.8%** |

| Hop by hop: gold sub-questions, earlier answers carried, earlier paragraphs read | Current search tool | Evidence engine |
|---|---|---|
| This hop's paragraph is the first unread result | 44.8% | **74.4%** (top 3: 90.0%) |
| Every hop's paragraph is first (whole chain) | 13.3% | **48.0%** |

**Reading these numbers:**
- The whole-question numbers compare the ranker alone.
- The hop-by-hop numbers use MuSiQue's gold decomposition and gold hop answers. They are an
  **upper bound** for retrieval under the register approach, not a QA score. The model's own
  decomposition and hop answers will be worse.
- The graph walk alone (reading the top unread passage, then seeding the next search with what
  was read) gives no gain over a single search (all supporting in 8 reads: 40.9% vs 40.8%). The gain
  comes from decomposition plus carried answers. That is why the register is part of the engine,
  not an option.

## 5. Determinism and limits

**Deterministic:**
- Passage ids do not depend on the order documents were added in.
- The same documents added in the same order always rank the same way; ties break on passage id.

**Limits:**
- Entities come from capitalization, quotes and titles, so lowercase concepts ("desalination")
  link only lexically.
- Collections live in the daemon's memory for its lifetime. A resumed run re-adds its documents
  from the journal.
- There are no embeddings, consistent with doc 21. A dense lane is the obvious next lane in the
  fusion.

## 6. Next: wiring the research recipe

1. Every source the agent fetches, and every recorded corpus, goes into a run collection.
   `web_search` uses the engine. Fixture corpora are searched by the engine directly.
2. Planning writes the register. The answer phase works one sub-question at a time from
   `evidence.pack`: search with the carried answers, read, resolve with the cited passages.
3. The loop's stop rule becomes "nothing open" instead of a step count.
4. The answer gate checks sufficiency, not quotes. Each resolved sub-question must cite read
   evidence. The final answer must equal the last hop's answer, and its type must match what the
   question asks for. An intermediate entity becomes a hard failure (doc 22). The quote check
   becomes advisory.
5. Measure on the research dev slice (doc 23), then on a fresh holdout. The vendored sample has
   21 untouched questions, and the pinned dev file has 2,417, so re-pluck from it. Then measure on a
   second benchmark the design has not seen (2WikiMultiHopQA or FRAMES).

## 7. Measured with a model (Qwen3-Coder-30B-A3B on Modal, 2 trials per question)

| Run | Plain loop | `adaptive` | `evidence` |
|---|---|---|---|
| Dev slice, 28 questions (`research-evidence-dev-modal`); EM / F1 | 73.2% / 0.792 (75.0% second arm) | 71.4% / 0.778 | 73.2% / **0.839** |
| Fresh holdout, 60 never-run questions (`research-evidence-holdout-modal`); EM / F1 | 45.0% / 0.551 | — | **46.7%** / 0.570 |
| Holdout, 2-hop | 48.4% | — | **54.8%** |
| Holdout, 3-hop | 36.8% | — | **44.7%** |
| Holdout, 4-hop | 50.0% | — | 25.0% |

**Overall.** On the holdout the gain is +1.7 points, with a 95% interval of −7.5 to +10.8: not
significant. The release-1 `adaptive` strategy was 8.8 points *below* the plain loop on its holdout.

**What the journals show:**
- **2- and 3-hop.** The engine and the register help by +6 to +8 points. Hops are found and
  chained.
- **4-hop.** The model's plan matched the true number of hops only 30% of the time (82% for
  2-hop). It plans three hops for a four-hop question, resolves all three correctly, and answers
  with the third (California → Brannan → Sacramento, where Rio Linda was asked). The register
  cannot know about a hop that was never planned.
- **Gate rejections.** 24 were "not found" answers when the model gave up mid-chain, and 16 were
  answers that were not the last hop's.
- **Answer landing.** Developed on the dev slice: replayed there it took 41 of 56 correct to 44,
  breaking none. It is part of the holdout numbers above.

**Next, in order of expected gain:**
1. **Plan completeness.** Before answering, check that the resolved chain covers the whole
   question. Every entity and relation the question names must be covered by some hop. If one is
   not, a new open requirement is added: a deterministic check, then one model call to name the
   missing hop.
2. **Bridge continuation instead of giving up.** On a "not found", search from the last resolved
   hop's evidence (`bridges`, focused on the open sub-question) before asking the model again.
3. **Cap plan size.** Some runs wrote a dozen sub-questions for a three-hop question.
4. **A second benchmark the design has not seen** (2WikiMultiHopQA or FRAMES), before any claim.
