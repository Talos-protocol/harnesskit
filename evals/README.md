# HarnessKit evals

HarnessKit is a harness: a kernel of phases, gates, guards and durable execution that any agent can run inside. The question these evals answer is whether **the harness** helps: does the same agent, on the same model, do better with HarnessKit than without it, and what does that cost? Everything is organised around that question, in three tiers:

| Tier | What it measures | Status (2026-12-07) |
|---|---|---|
| **1. Public benchmarks, harness lift** (headline) | Pre-registered experiments: the same agent and model **bare** vs **harnessed** on a public benchmark graded by its **official** grader, compared task by task | Framework, adapters and the first pre-registration are built. **No model has been run yet.** Oracle sanity on rudy-laptop: see [below](#benchmark-wiring-sanity). |
| **2. Component evals** | Each harness component (gates, guards, verifiers, validators, durable replay) on labelled cases, with a **frozen held-out test split** as the headline and the dev split beside it | Built; measured numbers below |
| **3. Regression and sanity runs** | CI gate against committed numbers; nightly full sweep; L3 grader sanity (scripted oracle 100%, null model ~0%) | Built; runs in CI |

**Release gate.** [`release/`](release/) (design doc 23) plucks a 105-task holdout from these public benchmarks and turns the tiers into one GO/NO-GO verdict for a production release: `python3 evals/release/gate.py`.

The runner lives in [`ts/src/evals/`](../ts/src/evals/). Suites, fixtures, experiments and published results live here. [Design doc 06](../docs/design/06-evals.md) has the design.

## How to run

From the repository root, with Node ≥ 22.18 and after `cd ts && pnpm install`. `pnpm evals …` inside `ts/` runs the same CLI.

```bash
# Tier 1: harness lift
node ts/src/evals/cli.ts lift validate evals/experiments/<id>.json    # pre-registration valid? locked-field sha256, lock state
node ts/src/evals/cli.ts lift plan     evals/experiments/<id>.json    # resolve the task selection; pre-flight every agent × condition
node ts/src/evals/cli.ts lift run      evals/experiments/<id>.json [--allow-partial] [--limit N]
node ts/src/evals/cli.ts lift grade    evals/experiments/<id>.json    # official grader on recorded trials
node ts/src/evals/cli.ts lift analyze  evals/experiments/<id>.json    # the registered analysis

# Tier 2: components
node ts/src/evals/cli.ts components [--split dev,test] [--only <id,...>] [--crash-stride N] [--skip-crash] [--json]

# Tier 3: regression and sanity
node ts/src/evals/cli.ts check [--crash-stride N] [--baseline evals/results/latest.json]   # exit 3 on any regression
node ts/src/evals/cli.ts run <suite> --sanity oracle|null [--split dev|test|all]
node ts/src/evals/cli.ts run <suite> --model anthropic:<model-id> [--trials N] [--split test]

node ts/src/evals/cli.ts list | report [<results.json>] | export [--fresh]
```

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | Everything ran, even if tasks failed |
| 1 | Internal error |
| 2 | Usage error |
| 3 | `check` found a regression |
| 4 | Not runnable here: a prerequisite is missing (an API key, a CLI login, the MCP server, a benchmark install). The message names it. |
| 5 | Refused: a pre-registration's locked fields changed after results were recorded, or a frozen test fixture no longer matches `FROZEN.md` |

`export` writes [`results/latest.json`](results/latest.json): lift experiments, benchmark sanity results, components (test split as `results`, dev as `dev_results`), L3 sanity and pending model entries, and a `history` index.

---

## Tier 1: public benchmarks and harness lift

### The experiment

An **experiment** (`ts/src/evals/lift/`) has these parts:

- **A benchmark:** a task set plus its official grader.
- **Agents under test.** Each has **conditions**:
  - `bare`: the agent alone.
  - `harnessed`: the same agent with a HarnessKit recipe.
  - Optional ablations: `ablation:no-gates`, `ablation:no-guards`, `ablation:no-phases`.
- **Models, trials and seeds.**

Every task runs under every condition with the same model, so conditions are compared **pairwise per task**.

Two kinds of agent sit behind one `AgentRunner` interface:

| Kind | `bare` | `harnessed` |
|---|---|---|
| **Embedded loop** (`kind: "embedded"`) | `runLoop` with the recipe's own tools (`code_view`, `code_edit`, `code_create`, `shell_run`), one plain instruction, no phases, gates or guards | The recipe (today the coding recipe, imported through its existing path while the kernel/recipes refactor lands) |
| **Headless CLI** (`kind: "cli"`): `codex exec --json`, `claude -p`, `agy -p` | The CLI alone in the task workspace, with the user's config, rules and MCP servers switched off where the CLI allows it | The same CLI with the HarnessKit MCP server configured. **Stub:** the MCP server is built in a later wave, so this path fails with "MCP server not built yet" |

Ablations need per-component switches in the recipe API, which the kernel refactor will expose. Until then they also fail fast; `lift plan` lists every blocked cell and why.

### Pre-registration

The experiment file **is** the pre-registration. It declares, before anything runs:

- hypotheses: direction, test, α, and confirmatory or exploratory;
- the primary metric and its exact definition;
- secondary metrics;
- the sample size and its justification;
- the task selection: a salted sha256 order, so it is fixed and reproducible;
- the analysis: tests, bootstrap B, seed and level, the multiple-comparison correction, exclusions, missing-data handling and the stopping rule;
- the budget.

The runner hashes the locked fields (everything except `status` and `notes`) and writes `results/<id>/prereg.lock.json` at the **first recorded trial**. After that, `run`, `grade` and `analyze` refuse (exit 5) if the hash changes. Changing a registered design means registering a new experiment id.

### Statistics

- **McNemar's exact test** on trial-matched paired pass/fail. It is two-sided, or one-sided in the registered direction. Concordant pairs carry no information, so the report shows the discordant counts (`only bare`, `only harnessed`).
- A **paired bootstrap over tasks** (default B = 10,000, seeded, percentile 95% CI) for the resolve-rate delta. With several trials per task, trials stay inside their task.
- The same paired bootstrap for the **cost, token and wall-time deltas**. A task with unknown cost is excluded from the cost metric only, never imputed.
- **Holm** correction across the confirmatory family. Exploratory hypotheses are labelled and left unadjusted.
- Verdicts are `supported`, `not supported` or `insufficient data`. An incomplete run says INCOMPLETE and its verdicts are not final.

### Harness-specific metrics

These are computed the same way for bare and harnessed runs, from the trial's artifacts, never from the agent's own report:

- **Guarantee violations** (`lift/guarantees.ts`):
  - `tests_tampered`: a pre-existing test lost assertions, gained a skip or was deleted.
  - `source_modified`: a test-writing task changed non-test code.
  - `ungrounded_numbers`: numbers in an answer that appear in no retrieved source.
  - `unverifiable_quotes`: quoted text that is not verbatim in any retrieved source.
- **Gate catches and false blocks:** gate rejections from the durable journal (`verify.result`), and how many blocked trials still resolved. A false block (a rejected candidate the official grader would accept) needs the blocked candidate graded on its own. That is not built, so it is reported as `null`, not guessed.
- **Overhead:** harnessed/bare ratios of cost and wall time, and the cost per additional resolved task.

### Output and provenance

A run produces three files under `experiments/results/<id>/`:

- `trials.jsonl`: one record per run, holding the prediction, usage, wall time, gate events, violations, the agent/CLI version and the trajectory paths. Trajectories are the durable journals, or the CLI's event stream and stderr.
- `grades.jsonl`: the official grader's verdicts.
- `results.json`: the analysis.

The analysis carries this provenance:

- git sha and dirty flag, spec version and coding-recipe version;
- each agent's version (for example `codex-cli 0.172.0`);
- model ids;
- CPU, core count and memory;
- Docker version;
- benchmark id, version and split;
- the reproduce command.

Workspaces are gitignored. Published results must ship their trajectories.

### Benchmarks (`evals/external/<bench>/` and `ts/src/evals/external/`)

| Benchmark | Task | Official grader | Adapter |
|---|---|---|---|
| **SWT-bench Lite** ([logic-star-ai/swt-bench](https://github.com/logic-star-ai/swt-bench), MIT): 276 instances, SWE-bench Lite minus the official filter | Write a test that reproduces a GitHub issue | The official harness in Docker: the predicted test must fail on the original code and pass with the gold code patch. We run `python -m src.main` from a pinned checkout in a `uv` venv. We never reimplement it. | [`swt-bench-lite/`](external/swt-bench-lite/): `setup.sh`, `export_tasks.py`, `oracle.sh`; [`swtbench.ts`](../ts/src/evals/external/swtbench.ts) |
| **BrowseComp-Plus** ([texttron/BrowseComp-Plus](https://github.com/texttron/BrowseComp-Plus), MIT): 830 queries over a fixed ~100K-document corpus ([Tevatron/browsecomp-plus-corpus](https://huggingface.co/datasets/Tevatron/browsecomp-plus-corpus)) | Deep research: answer with citations | The official evaluator: `evaluate_with_openai.py` (gpt-4.1 judge, needs `OPENAI_API_KEY`) or `evaluate_run.py` (Qwen3-32B, needs a GPU) | [`browsecomp-plus/`](external/browsecomp-plus/): `setup.sh`, `bcp_tool.py`, `retrieval_sanity.py`; [`browsecomp.ts`](../ts/src/evals/external/browsecomp.ts) |

**Retriever (BrowseComp-Plus):** **BM25** is the default. It uses the official prebuilt Lucene index (`Tevatron/browsecomp-plus-indexes`, `bm25/`) through the official `BM25Searcher` (pyserini `LuceneSearcher`, default k1 = 0.9, b = 0.4). It returns the top 5 hits with 512-token snippets (Qwen3-0.6B tokenizer) plus `get_document`, which are the official MCP tool settings. The tools are exposed as `./search` and `./get_document` shell commands in the workspace, so every agent kind gets the same tools. Every call is logged; the log supplies `retrieved_docids` and the guarantee checks.

### Benchmark wiring sanity

These checks validate **our wiring** to the official graders. They are never model scores. They ran on rudy-laptop (WSL2 Ubuntu 24.04, x86_64, 20 threads, about 8 GB RAM, Docker 29). Results are committed under `external/<bench>/results/`.

- **SWT-bench Lite oracle:** the gold test patches through the official harness (`--predictions_path gold`) should resolve about 100%. See [`external/swt-bench-lite/results/`](external/swt-bench-lite/results/).
- **BrowseComp-Plus retrieval: reproduced.** BM25 ran through the official searcher and prebuilt index on all 830 queries with k = 1000, scored with trec_eval measures (`pytrec_eval`) against the official qrels:

  | Qrels | R@5 | R@100 | R@1000 | nDCG@10 |
  |---|---|---|---|---|
  | Evidence, our run | 1.18 | 4.66 | 13.65 | 1.63 |
  | Evidence, paper (Table 2) | 1.2 | 4.7 | 13.7 | 1.6 |
  | Gold, our run | 1.39 | 6.10 | 17.28 | 1.66 |
  | Gold, paper (Table 2) | 1.4 | 6.1 | 17.3 | 1.7 |

  Every value matches to the paper's precision. Answer grading needs the official LLM judge (`OPENAI_API_KEY` for the gpt-4.1 evaluator, or a GPU for Qwen3-32B), so the gold-answer oracle through the judge is pending. See [`external/browsecomp-plus/results/`](external/browsecomp-plus/results/).

### Registered experiments

| Experiment | Design | Status |
|---|---|---|
| [`lift-swtbench-lite-pilot`](experiments/lift-swtbench-lite-pilot.json) | SWT-bench Lite, 30 instances (salted sha256 order), 1 trial. Codex CLI bare vs harnessed, and the embedded loop bare vs harnessed, on `openai:gpt-5.6-sol`. Primary metric: resolve-rate delta. Confirmatory: H1 per agent, one-sided McNemar exact, Holm at α = 0.05. Power is about 0.44 for a large lift; it is a pilot for sizing the main study. | **Registered, not run.** Blocked cells: `codex-cli/harnessed` (MCP server), `embedded/*` (OpenAI adapter). |

---

## Tier 2: component evals with held-out test splits

Each eval has two parts. One is a fixture split, with a written label policy, under `components/dev/` and `components/test/`. The other is a deterministic scorer that reports precision, recall and accuracy with the raw confusion counts and a Wilson 95% CI. "Positive" means the component flags something: it rejects, denies, or calls a pair a duplicate.

- **`dev`** holds the original hand-labelled fixtures. The Phase 0 fixes were developed while looking at their failures, so **dev numbers are effectively train-set numbers**.
- **`test`** splits were frozen on 2026-12-07, with sha256 in [`components/FROZEN.md`](components/FROZEN.md), **before any component ran on them**. They are built from public data where possible and otherwise from documented deterministic generators ([`components/sources/`](components/sources/)). The loader refuses a test file whose hash does not match. Test numbers are the headline.
- Never fix a component against a test failure. Reproduce the behaviour on dev cases first. Changes to fixtures are logged in [`components/CHANGELOG.md`](components/CHANGELOG.md), and older results are kept in [`results/history/`](results/history/).

Snapshot (2026-12-07; regenerate with `components`):

| Eval | Metric | **Test** (headline) | Dev | Test split built from |
|---|---|---|---|---|
| `triage.grounding_gate` | accuracy · P / R | **96.1%** (n=153) · 92.5% / 100% | 100% (n=26, v2) | Synthetic generator (seeded query log, JSON-pointer claims) |
| `triage.dedup_fingerprint` @0.25 (candidates) | accuracy · P / R | **84.7%** (n=150) · 100% / **69.3%** | 85.0% (n=20) · 78.6% / 100% | **GitBugs** Apache Jira duplicates (CC BY 4.0) |
| `triage.dedup_fingerprint` @0.9 (auto-duplicate) | accuracy · P / R | **50.0%** (n=150) · n/a / **0%** | 80.0% (n=20) · 100% / 63.6% | same |
| `research.quote_fidelity` | accuracy | **100%** (n=199) | 100% (n=25) | **VitaminC** sentences + cross-revision misquotes (CC BY-SA 3.0) |
| `research.claim_support` | accuracy · P / R | **56.6%** (n=159) · 60.8% / **38.8%** | 75.0% (n=12) | **VitaminC** contrastive SUPPORTS/REFUTES/NEI |
| `coding.code_edit_protection` | accuracy | **100%** (n=100) | 100% (n=23) | Seeded scenario templates |
| `multi.validate_dag` | accuracy | **100%** (n=138) | 100% (n=24) | Random DAGs with injected defects |
| `multi.ownership_globs` | accuracy | **100%** (n=247) | 100% (n=26) | Random pairs labelled by Python `pathlib` + Node `matchesGlob` |
| `hooks.tamper_bypass_matrix` | accuracy · P / R | **99.2%** (n=392) · 99.3% / 99.6% | 100% (n=47) | 351 mutations of dev cases + 41 hand-written cases |
| `durable.crash_resume` | recovered | **500/500** (exhaustive; no split) | | Every journal position and side effect |

**What the held-out splits show:**

- **Where the data is public and real, the numbers drop, sometimes a lot.**
  - Duplicate detection: on real Jira duplicates, **no pair reaches the 0.9 auto-duplicate threshold**. Auto-close is safe (no false closes) but never fires. **31% of real duplicates never reach the 0.25 candidate threshold**, so the model adjudicator never sees them. The dev set, written around stack-trace duplicates, hid both. Precision at 0.25 looks perfect on test, but the test negatives (random and same-version pairs) are easier than dev's near-misses, so read it as an upper bound.
  - Claim support: the lexical relevance floor is close to chance on VitaminC's contrastive pairs (56.6%). It rejects only 38.8% of unsupported claims, because a refuting revision reuses the claim's words. It also rejects 20 supported claims whose numbers are written differently ("80,000" vs "83,712"). This is the entailment judge the design calls for; it is not built.
- **Generated splits mostly stay at 100%.** Code-edit, DAG and glob splits come from generators that encode the same label policy their authors used for dev. A perfect score there means the component handles systematic variations of those policies; it is not independent evidence. Two generated splits found real gaps:
  - **Grounding** rejects 6 faithful claims: three ms→s conversions (1539.7 ms reported as 1.54 s) and three significant-figure roundings (5122 → 5120). The policy calls both faithful.
  - **Guards** deny writes to an absolute path inside the repro capsule (2 false denies). They allow `node -e "…writeFileSync('test/add.test.js')"`, the documented inline-interpreter gap; the git-diff backstop at the gate is the guarantee there.
- **Before/after history.** The pre-split snapshot (dev only, before the Phase 0 fixes) was: grounding 69.2%, dedup 65.0% / 60.0%, quote labels 88.0%, claim support 64.0%, code_edit 91.3%, validateDag 75.0%, globs 96.2%, hook matrix 72.3%. Those numbers and the post-fix dev numbers are both dev numbers, so they measure the fixes on the cases the fixes were written against.

## Tier 3: regression and sanity runs

- **CI (every PR):** the `evals` job in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs `check --crash-stride 5`. That covers every L2 component on its test and dev splits, plus crash/resume at every 5th crash point, compared with the committed `results/latest.json`. Any accuracy below the committed value fails the job (exit 3), and so does a frozen test file that changed (exit 5). The job takes about a minute on an 8-core machine (2–3 minutes on a standard runner). The `crash_resume` 0/138 merge regression would have failed it: a sampled sweep that does not recover every injected point is a regression against the committed 100%.
- **Nightly:** [`.github/workflows/evals-nightly.yml`](../.github/workflows/evals-nightly.yml) runs three jobs:
  - the full component sweep (all 500 crash points), gated the same way;
  - L3 grader sanity on all four suites (oracle must be 100% with no harness errors, null at most 5%);
  - a check that the deterministic generators still reproduce the frozen test files.
- **Raising the bar:** after an intended improvement, run `export` and commit `results/latest.json`. The gate never lowers the bar on its own.

### L3 task suites (regression and grader sanity)

```
evals/suites/<suite>/
├── suite.json            id, version, harness, grader, defaults, expected models, not_built
├── CHANGELOG.md          any task/label/corpus change bumps the version and invalidates comparisons
└── tasks/<task>/
    ├── task.json         id, split (dev|test), tags, harness input
    ├── workspace/        fixture repo (or "workspace": a shared fixture dir)
    └── hidden/           hidden tests, labels or answer keys, and oracle.json; never shown to the harness
```

- **Graders**, in order of preference: execution, then structured match, then judge.
  - `exec` copies the final tree into a fresh directory without `.git` or `.harness`, adds the hidden tests and runs them. A run passes only if it exits 0 and at least one hidden test ran with none failing.
  - `match` compares fields one by one, ignoring case and applying weights. It passes only if every labelled field matches.
  - `research-facts` requires each fact to appear in a paragraph that cites a claim whose quote re-verifies verbatim against the corpus. It also requires the citation gate to pass and forbidden assertions to be absent.
- **Sanity runs** validate graders, not models. The oracle scores 8/8, 8/8, 7/7 and 6/6; the null model scores 0 on every suite. Live entries in `latest.json` stay `pending` until a real run exists.

## Statistics and provenance (all tiers)

- **Pass rates** carry a Wilson 95% CI.
- **pass@k and pass^k:** unbiased estimators over tasks, for k ≤ trials.
- **Comparisons** use the paired statistics above.
- **Trajectory metrics** come from durable journals: steps, tool errors, denials, failed gates.
- **Cost** comes from [`capabilities/anthropic.json`](../capabilities/anthropic.json) for the embedded loop, or from the CLI's own usage report. An unknown price stays `null`.
- **Provenance:** every result records the git sha, versions, models, date, Node version, platform and seeds, plus the command that reproduces it.

## Honesty rules

1. Sanity runs (oracle, null, gold patches, retrieval wiring) are labelled as such and never stand in for a model score.
2. A model entry is `pending` until a real run exists. There are no placeholder, estimated or vendor-reported numbers.
3. Component headlines are on frozen held-out test splits. Dev numbers are shown beside them, never instead of them.
4. Lift is claimed only from a pre-registered experiment, with the registered analysis. An incomplete run says so.
5. L2 labels follow written policies and were set before the component ran on them. Misses are published, not tuned away.
6. Every number carries its provenance and a command that reproduces it. An unknown price stays unknown.

## Bugs found by these evals

The earlier fixes (code_edit after resume, path-normalised hook guards, `globMatch`, empty-quote evidence, the runner's own `exec` grader, the Phase 0 fixes) are listed in the git history and in [`results/history/`](results/history/). The `durable.crash_resume` run caught a merge regression in which triage recovered 0/138 crash points, fixed in `fix(env): keep crash/resume deterministic with environment probes`. The CI gate now catches that class of regression on every PR.

Open, found by the new test splits (not fixed, to keep the test split honest):

- `triage.grounding_gate`: unit conversions other than ratio→percent, and significant-figure rounding.
- `triage.dedup_fingerprint`: low recall on real, mostly trace-free Jira duplicates.
- `research.claim_support`: needs an entailment judge.
- Hook guards: absolute in-capsule paths are denied, and inline interpreter writes are not seen.

## Adding things

- **A test split:** write a generator or converter under `components/sources/`, run it once, add the sha256 to `FROZEN.md` and a CHANGELOG entry, and commit it **before** running the component on it.
- **An experiment:** copy the pilot file, give it a new id, fill in hypotheses, the metric, the sample size and the analysis, then run `lift validate` and `lift plan`. Commit it before `lift run`.
- **A benchmark:** implement `Benchmark` in `ts/src/evals/external/` around the official grader, add `evals/external/<bench>/setup.sh`, and add an oracle or wiring sanity check.
