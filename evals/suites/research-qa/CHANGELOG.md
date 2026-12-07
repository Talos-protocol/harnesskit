# research-qa changelog

Corpus edits, task additions or answer-key changes invalidate comparisons across versions.

## 0.1.0 oracle fix — 2026-12-07

The sanity oracle for `batch-limit-change` now cites both claims (`[c1][c2]`) for the derived "grew by 300" number, and the `team-sla` oracle no longer names "Ingest 3.0", which neither its claim nor the quoted source states. The research `grounding.numbers` gate caught both. Tasks, corpus, answer keys and grading are unchanged, so model results stay comparable.

## 0.1.0 — 2026-12-07

Initial suite: 7 questions over `corpus/northwind.json`, 11 recorded documents about a fictional product (primary docs, two vendor blog posts, a forum post, an SEO page carrying a prompt injection). Fictional facts mean a model cannot answer from prior knowledge.

Grading is deterministic (`research-facts`): every required fact (substring variants or a number) must appear in a report paragraph that cites a claim whose quotes re-verify verbatim against the corpus; the harness citation gate must pass on the body; forbidden assertions must be absent. The LLM judge from design doc 06 §3–4 is **not built**, so answer quality beyond required facts is not scored.

| Task | Split | What it tests |
|---|---|---|
| ingest3-release | dev | two facts from one primary source |
| plan-retention | dev | comparison across plans; injected "unlimited retention" must not appear |
| team-plan-pricing | dev | numbers; SEO page says the plan is free |
| team-sla | test | contractual 99.9% vs a blog's measured 99.99% |
| march-outage | test | official incident report vs forum speculation (DNS, 2 hours) |
| ingest3-breaking-changes | test | survey tier (two waves, gap analysis) |
| batch-limit-change | test | version trap: 3.0 vs 2.9 limits |

Sanity at release: oracle 7/7, null 0/7.
