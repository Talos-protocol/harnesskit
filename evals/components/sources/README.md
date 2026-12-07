# Test-split sources

Each script here builds one frozen test split in `../test/`. All of them are deterministic: a fixed seed or salt, pinned input revisions and pinned input hashes. Re-running a script reproduces the committed file byte for byte, and [`../FROZEN.md`](../FROZEN.md) records the sha256. Raw downloads go to `.cache/`, which is gitignored.

| Split | Command | Inputs |
|---|---|---|
| `triage-grounding` | `node evals/components/sources/triage-grounding/generate.ts` | none (seed `triage-grounding-test-v1`) |
| `triage-dedup` | `python3 -I evals/components/sources/triage-dedup/fetch.py && python3 -I evals/components/sources/triage-dedup/convert.py` | GitBugs CSVs at a pinned commit (CC BY 4.0) |
| `research-quotes` | `python3 -I evals/components/sources/research-quotes/convert_vitaminc.py` | VitaminC `test.jsonl` at a pinned revision and sha256 (CC BY-SA 3.0); downloaded on first run |
| `code-edit` | `node evals/components/sources/code-edit/generate.ts` | none (seed `code-edit-test-v1`) |
| `multi-dag` | `node evals/components/sources/multi-dag/generate.ts` | none (seed `multi-dag-test-v1`) |
| `multi-globs` | `node evals/components/sources/multi-globs/generate.ts` | none; needs `python3` ≥ 3.13 for the reference matcher (the Python version is recorded in the file) |
| `hook-guards` | `node evals/components/sources/guards/generate.ts` | `../dev/hook-guards.json` and `guards/hand-written.json` |

How the labels are made:

- **Public data** (dedup, research): the dataset's own gold labels, mapped to our label policy as written in each script's docstring. Known label noise is stated there; for example, a GitBugs "non-duplicate" means only that the pair is not marked as a duplicate.
- **Generators** (grounding, code-edit, DAG): labels by construction from the dev label policy. Each template's docstring names the rule it encodes.
- **Independent oracles** (globs): two reference glob matchers that do not share code with the harness. Pairs where they disagree are dropped and counted.
- **Mutations plus hand-written cases** (guards): a mutation never changes what a call does, so it keeps its parent's label. The hand-written cases were committed on their own (`test(evals): hand-written guard cases…`) before the guards were run on them.
