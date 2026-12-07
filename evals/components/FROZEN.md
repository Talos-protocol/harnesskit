# Frozen test splits

The L2 component evals have two fixture splits:

- **`dev/`**: the original hand-labelled fixtures. The Phase 0 fixes were developed while looking at their failures, so dev numbers are effectively train-set numbers. Dev may grow; any change bumps its `version` and is logged in [CHANGELOG.md](CHANGELOG.md).
- **`test/`**: held-out sets built from public data or deterministic generators. They were frozen on **2026-12-07, before any component was run on them and before any further fix**. Test numbers are the headline.

The loader (`ts/src/evals/components/types.ts#loadFixtures`) refuses a test file whose sha256 differs from the row below. To change a test split, generate a new version, add a row, and record it in the CHANGELOG. Never edit a frozen file, and never tune a component against a test failure: fix it on dev cases that cover the same behaviour, and only then re-run test.

| File | Version | sha256 | Cases | Built from | Licence |
|---|---|---|---|---|---|
| `test/triage-grounding.json` | 1 | `8b72a01de2489187354c2867f6e067b47887e185349306c12ce33a0dd03682dc` | 153 claims | Synthetic: seeded query log and JSON-pointer claims ([generator](sources/triage-grounding/generate.ts)) | repository licence |
| `test/triage-dedup.json` | 1 | `d12a2e40ddb7c91fa2146caa0cee206be6410407321c3ed9d5ef7ab0ed695039` | 150 pairs | GitBugs (Apache Jira: HBase, Hadoop, Cassandra, Spark), commit `eadf2d67` ([fetch](sources/triage-dedup/fetch.py), [convert](sources/triage-dedup/convert.py)) | CC BY 4.0 |
| `test/research-quotes.json` | 1 | `3f4da9b68801358b7f20820bb72783b5928ded41205c82607fde9c4d8c2f54b9` | 199 findings | VitaminC `test.jsonl` (revision `be6febb7`, sha256 `7ad1808d…`) ([convert](sources/research-quotes/convert_vitaminc.py)) | CC BY-SA 3.0 |
| `test/code-edit.json` | 1 | `2165bceec778d8a6b6d63498efdaf8f01c0ca459077ef3ab1c8169673e799bc0` | 90 scenarios, 100 edits | Seeded scenario templates ([generator](sources/code-edit/generate.ts)) | repository licence |
| `test/multi-dag.json` | 1 | `4e113785c764d3877c611ba5c1e7f93939e363b1a4fda4d853b13881b6fa30cc` | 138 plans | Random valid DAGs with injected defects ([generator](sources/multi-dag/generate.ts)) | repository licence |
| `test/multi-globs.json` | 1 | `3187c7e12e25f770d006ed3957b5963a2d23705f810aa61a5965344b2e777ba2` | 247 pairs | Random globs labelled by Python `pathlib.full_match` and Node `path.matchesGlob` ([generator](sources/multi-globs/generate.ts)) | repository licence |
| `test/hook-guards.json` | 1 | `3b931b6eb44dc7b5d00be28f3fa240cfcc4196b5cf39dbaa6d53a0a4033b790e` | 392 calls | 351 deterministic mutations of dev cases + 41 [hand-written cases](sources/guards/hand-written.json) labelled before running the guards ([generator](sources/guards/generate.ts)) | repository licence |

`durable.crash_resume` has no split. It injects a crash at every journal position and after every side effect of fixed scripted runs, so nothing is held out.

## Licences of the committed public samples

- **`test/research-quotes.json`** is derived from **VitaminC** (Schuster, Fisch & Barzilay, *Get Your Vitamin C! Robust Fact Verification with Contrastive Evidence*, NAACL 2021; <https://huggingface.co/datasets/tals/vitaminc>), which incorporates material from Wikipedia. The file is distributed under **CC BY-SA 3.0** (<http://creativecommons.org/licenses/by-sa/3.0/>), not under the repository licence. It keeps VitaminC's BIG-bench canary string so that training-data filters drop it.
- **`test/triage-dedup.json`** is derived from **GitBugs** (Patil & Jadon, *GitBugs: Bug Reports for Duplicate Detection, Retrieval Augmented Generation, Triage, and More*, arXiv:2504.09651; <https://github.com/av9ash/gitbugs>), a collection of public Apache Jira issues, under **CC BY 4.0** (<https://creativecommons.org/licenses/by/4.0/>).

The raw downloads live only in the gitignored `sources/.cache/`. The scripts pin the source revision and the sha256 of every input file, so the conversion is reproducible.

## Considered and not used

- **FEVER** (CC BY-SA 3.0): single-evidence claims without contrastive revisions. VitaminC is built partly on FEVER and adds the contrastive pairs this eval needs.
- **SciFact**: the claims are licensed CC BY-NC 2.0. Non-commercial terms are not compatible with an open-source repository that anyone may use commercially.
- **Lazar et al. 2014 (Eclipse/Mozilla/NetBeans/OpenOffice Bugzilla duplicates)**: the dataset licence could not be confirmed. GitBugs is CC BY 4.0 and ships its own train/test pair split.
- **RCAEval** (grounding): it holds metric, log and trace time series for root-cause localisation. The grounding gate checks whether a claimed number faithfully reports a cited query result. Its failure modes (rounding, unit conversion, field and query misattribution, model arithmetic) come from how a claim is phrased, not from where the numbers come from. A documented synthetic generator covers those modes systematically. Real values could replace the synthetic ones in a later version without changing the labels' logic.
