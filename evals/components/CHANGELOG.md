# L2 component fixtures: changelog

Any change to a fixture file bumps that file's `version`. A changed dev split invalidates dev comparisons across versions. A test split is never changed in place: a new test version gets a new row in [FROZEN.md](FROZEN.md). Earlier results are kept under [`evals/results/history/`](../results/history/).

## 2026-12-07: dev/test split

- **Restructure.** The fixtures moved from `evals/components/<name>.json` to `evals/components/dev/<name>.json`, and each gained `"split": "dev"` and a `"version"`. They are the **dev** split because the Phase 0 fixes were developed while looking at their failures. Labels are unchanged.
- **New frozen test splits** for all seven labelled evals: see [FROZEN.md](FROZEN.md) for sources, generators, sizes, hashes and licences.
- **`dev/triage-grounding.json` v1 → v2.** The two grounded claims written before the gate took a JSON pointer now carry one: `exact-log-matches` gets `"field": "/matches"` and `nested-template-count` gets `"field": "/templates/0/count"`. Values, labels and the other 24 claims are unchanged. Under v1 the gate rejected both claims because they had no field, so v1 scored 24/26 (92.3%). That result is kept in [`results/history/2026-12-07-components-pre-split.json`](../results/history/2026-12-07-components-pre-split.json).
- **Metric split.** `research.quote_verifier` mixed two questions. It is now two evals on the same fixtures:
  - `research.quote_fidelity` (deterministic): is each quote verbatim in its named source? Label `quote_present`.
  - `research.claim_support` (semantic): do the quotes establish the claim? Label `supports_claim`. It is scored with the harness's semantic check alone (`relevanceProblem`), on the quotes as given.

  The old `claim_support` number (84.0%) ran the full verifier and so counted the reformatted-date case as a support miss. That case is a verbatim question. The other three misses are semantic (wrong version, test-vs-production overgeneralisation, fragment-only quote) and are still misses under the new metric.
