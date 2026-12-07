# SWT-bench Lite adapter

[SWT-bench](https://github.com/logic-star-ai/swt-bench) (Mündler et al., NeurIPS 2024; MIT). Given a GitHub issue and the repository at its base commit, the agent writes a test that **reproduces** the issue. The official harness grades a prediction (a unified diff) in Docker. The prediction is *resolved* when the test fails on the original code and passes once the gold code patch is applied. SWT-bench Lite is SWE-bench Lite minus `dataset/filter_cases_lite.txt`: 276 instances.

We never reimplement the grader. [`ts/src/evals/external/swtbench.ts`](../../../ts/src/evals/external/swtbench.ts) writes a predictions file and runs `python -m src.main` from the official checkout.

| File | Purpose |
|---|---|
| `setup.sh` | Clone the official harness at a pinned commit (`be12d4c`) into `~/bench/swt-bench` and `uv sync --frozen` its venv |
| `select_instances.py` | Deterministic subset: the official Lite ids sorted by `sha256(salt:id)` |
| `export_tasks.py` | Export instances as the official loader returns them: `tasks.jsonl` (what an agent may see) and `gold.jsonl` (oracle only; never placed in a workspace) |
| `oracle.sh` | Oracle sanity: the gold test patches through the official harness (`--predictions_path gold`), one instance at a time, cleaning instance images after each (`--cache_level env --clean True`) and env images when free disk drops below `MIN_FREE_GB` |
| `collect_oracle.py` | Gather the official per-run reports into one summary |
| `results/` | Committed sanity summaries |
| `cache/` | Gitignored: logs, exported tasks, repo mirrors |

```bash
bash evals/external/swt-bench-lite/setup.sh
bash evals/external/swt-bench-lite/oracle.sh 10 hk-oracle-v1   # expect ~100% resolved
```

On WSL2, a Docker Desktop `credsStore` in `~/.docker/config.json` breaks the harness's image builds. `oracle.sh` and the TS adapter then point `DOCKER_CONFIG` at a clean config (public images only).

## Prompt

The prompt is the same for every agent and condition, from `SWT_PROMPT` in `swtbench.ts`. It gives the issue and asks for a test that fails now and passes once the issue is fixed, added to the existing test suite, without changing non-test code. The prediction is the full diff against the base commit, excluding `.harness/`. The guarantee checks flag non-test changes (`source_modified`) and weakened pre-existing tests (`tests_tampered`).
