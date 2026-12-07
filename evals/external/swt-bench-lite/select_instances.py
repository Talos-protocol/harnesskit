"""Deterministic SWT-bench Lite subset.

Loads the official Lite instance list exactly as the official harness does
(SWE-bench Lite minus dataset/filter_cases_lite.txt, i.e. --filter_swt), sorts
the ids by sha256(salt + ":" + id) and prints the first N.

Run with the official harness's venv python, from its checkout (cwd):
    .venv/bin/python <this file> --n 10 --salt swtbench-lite-oracle-v1
    .venv/bin/python <this file> --all            # every Lite id, sorted
"""
import argparse
import hashlib
import os
import sys

sys.path.insert(0, os.getcwd())  # the official harness checkout
from src.dataset import load_swebench_dataset  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=10)
    ap.add_argument("--salt", default="swtbench-lite-oracle-v1")
    ap.add_argument("--all", action="store_true")
    a = ap.parse_args()
    ds = load_swebench_dataset("princeton-nlp/SWE-bench_Lite", "test", False, True)
    ids = sorted(i["instance_id"] for i in ds)
    if a.all:
        print("\n".join(ids))
        return
    sel = sorted(ids, key=lambda x: hashlib.sha256(f"{a.salt}:{x}".encode()).hexdigest())[: a.n]
    print("\n".join(sel))


if __name__ == "__main__":
    main()
