#!/usr/bin/env python3
"""A fresh research holdout from the vendored MuSiQue sample (doc 24 §6).

  python3 -I evals/research/pluck_holdout.py [--n 60] [--salt hk-research-holdout-1]

Questions 201-400 of evals/external/data/musique-ans/tasks.jsonl (benchmark musique-ans-400) have
never been run in any round. Pick n of them stratified by hop count (proportional, at least one
per stratum), in salted sha256 order within each stratum; print the ids as JSON. Deterministic.
"""

import argparse
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(KIT, "evals", "release"))
from pluck import allocate, history  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=60)
    ap.add_argument("--salt", default="hk-research-holdout-1")
    a = ap.parse_args()
    rows = [json.loads(l) for l in open(os.path.join(KIT, "evals", "external", "data", "musique-ans", "tasks.jsonl"))][200:400]
    seen, _ = history()
    strata = {}
    for r in rows:
        if r["id"] not in seen:
            strata.setdefault(r["id"].split("hop")[0] + "hop", []).append(r["id"])
    alloc = allocate(strata, a.n)
    ids = []
    for k in sorted(alloc):
        ids += sorted(strata[k], key=lambda i: hashlib.sha256(f"{a.salt}|{k}|{i}".encode()).hexdigest())[: alloc[k]]
    print(json.dumps({"salt": a.salt, "pool": {k: len(v) for k, v in sorted(strata.items())}, "allocation": alloc, "ids": sorted(ids, key=lambda i: hashlib.sha256(f"{a.salt}|{i}".encode()).hexdigest())}))


if __name__ == "__main__":
    main()
