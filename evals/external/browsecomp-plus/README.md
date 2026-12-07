# BrowseComp-Plus adapter

[BrowseComp-Plus](https://github.com/texttron/BrowseComp-Plus) (Chen et al. 2025; MIT) has 830 BrowseComp questions over a **fixed**, human-verified corpus of about 100K web documents ([`Tevatron/browsecomp-plus-corpus`](https://huggingface.co/datasets/Tevatron/browsecomp-plus-corpus)). Because the corpus is fixed, retrieval is reproducible and the comparison isolates the agent.

| Part | Choice |
|---|---|
| Queries | `Tevatron/browsecomp-plus` (obfuscated), decrypted with the official `scripts_build_index/decrypt_dataset.py` into the gitignored checkout |
| **Retriever (default)** | **BM25**: the official prebuilt Lucene index (`Tevatron/browsecomp-plus-indexes`, `bm25/`) through the official `searcher.searchers.bm25_searcher.BM25Searcher`, which is pyserini `LuceneSearcher` with defaults k1 = 0.9, b = 0.4 |
| Tools | `./search "<query>"` returns the top 5 hits with snippets cut to 512 Qwen3-0.6B tokens; `./get_document <docid>` returns a full document. These are the official MCP tool settings (`k=5`, `snippet_max_tokens=512`), exposed as shell commands (`bcp_tool.py`) so every agent kind gets identical tools. Every call is logged. |
| Prompt | The official `QUERY_TEMPLATE` (`search_agent/prompts.py`), plus one sentence saying the tools are shell commands |
| Prediction | The official run-file format: `query_id`, `tool_call_counts`, `status`, `retrieved_docids`, `result[].output` |
| **Grader** | The official evaluator. `scripts_evaluation/evaluate_with_openai.py` uses a gpt-4.1 judge with the official grader template and needs `OPENAI_API_KEY`. `evaluate_run.py` uses a Qwen3-32B judge via vLLM and needs a GPU. We do not reimplement the judge. |

```bash
bash evals/external/browsecomp-plus/setup.sh   # slim uv venv (.venv-hk): pyserini, datasets, openai, transformers; BM25 index; decrypted queries
cd ~/bench/BrowseComp-Plus && .venv-hk/bin/python ~/harnesskit/evals/external/browsecomp-plus/retrieval_sanity.py --out <dir>
```

`setup.sh` installs only what BM25 retrieval, decryption and the OpenAI-judge evaluator need. The upstream project also pulls vLLM, DeepSpeed and CUDA torch for local judges and embedding retrievers. Needs Java 21.

## Sanity checks

- **Retrieval wiring** (`retrieval_sanity.py`, no model): BM25 for all 830 queries through the official searcher and index (k = 1000), scored with trec_eval measures (`pytrec_eval`) against the official `qrel_evidence.txt` and `qrel_golds.txt`. On rudy-laptop it reproduced the paper's BM25 rows (evidence 1.18/4.66/13.65/1.63 vs 1.2/4.7/13.7/1.6): [`results/retrieval-sanity-2026-12-07.json`](results/retrieval-sanity-2026-12-07.json). It is resumable (`--max-queries N`, rerun until `summary.json` exists), because Anserini materialises every hit's document and an 8 GB host cannot hold 1000 long pages per query for long.
- **Answer grading oracle:** gold answers in the official output format (`BrowseCompPlus.oracle`). Grading them needs the official LLM judge, so this check is pending until a key or a GPU host is available.

The guarantee checks compare the final answer with the texts the agent actually retrieved: `ungrounded_numbers` and `unverifiable_quotes`.
