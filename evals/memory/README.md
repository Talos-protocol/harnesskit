# Memory benchmarks

Tier 1 of the memory benchmark plan (design doc 21 §9): retrieval through the real memory engine,
no model involved.

```
curl -L -o /tmp/lme_s.json https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json
python3 -I evals/memory/longmemeval_retrieval.py /tmp/lme_s.json /tmp/lme_s_engine.json
```

Result on 2026-12-09 (hk-memory 0.1.0, 470 questions without abstention):

| all@1 | all@3 | all@5 | all@10 | all@20 | any@5 | ingest (median) | search (median) |
|---|---|---|---|---|---|---|---|
| 28.7% | 77.7% | 85.3% | 90.6% | 97.2% | 97.4% | 36 ms | 11 ms |

`all@k`: every labelled evidence session is among the top k sessions. For comparison, BM25 over
whole sessions scores 84.0% all@5 and 97.0% all@20 on the same questions.

Next tiers: LongMemEval-M retrieval; end-to-end answers with one reader and one judge for every
system; agent memory (LongMemEval-V2, repeated-repository coding tasks); poisoning, staleness,
replay and scale.
