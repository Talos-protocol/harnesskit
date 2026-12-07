"""Export SWT-bench Lite instances for the HarnessKit adapter, loaded exactly as the
official harness loads them (SWE-bench Lite, --filter_swt).

Run with the official venv from the official checkout (cwd):
    .venv/bin/python <this file> --out <cache dir>

Writes:
  tasks.jsonl  what the agent may see: instance_id, repo, base_commit, version,
               problem_statement, created_at
  gold.jsonl   what it must not: the gold test patch and gold code patch (used only
               by the oracle sanity check and never placed in a workspace)
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.getcwd())
from src.dataset import load_swebench_dataset  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    ds = load_swebench_dataset("princeton-nlp/SWE-bench_Lite", "test", False, True)
    ds = sorted(ds, key=lambda i: i["instance_id"])
    with open(os.path.join(a.out, "tasks.jsonl"), "w") as t, open(os.path.join(a.out, "gold.jsonl"), "w") as g:
        for i in ds:
            t.write(json.dumps({k: i[k] for k in ("instance_id", "repo", "base_commit", "version", "problem_statement", "created_at")}) + "\n")
            g.write(json.dumps({"instance_id": i["instance_id"], "test_patch": i["golden_test_patch"], "patch": i["golden_code_patch"]}) + "\n")
    print(f"exported {len(ds)} SWT-bench Lite instances to {a.out}")


if __name__ == "__main__":
    main()
