#!/usr/bin/env python3
"""Release tier A: the context engine's localization on the release suite's triage tasks, no model.

  python3 evals/release/engine_loc.py [--slice holdout|dev|both] [--out FILE]

For each SWE-bench Lite task the repository is unpacked at its base commit (GitHub tarball,
cached in ~/.cache/harnesskit/repos like the benchmark adapter) and indexed by the engine.
`code.locate(problem statement)` ranks files, and Acc@1/3/5 are taken against the files the gold
patch changes. This is the deterministic floor under the triage harness: what the engine alone
gives the model before it reads any code. It needs the network the first time a repository is
fetched.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(KIT, "python", "src"))
from harnesskit.engine import open_workspace  # noqa: E402

CACHE = os.environ.get("HK_REPO_CACHE", os.path.join(os.path.expanduser("~"), ".cache", "harnesskit", "repos"))


def tarball(repo, sha):
    os.makedirs(CACHE, exist_ok=True)
    tgz = os.path.join(CACHE, f"{repo.replace('/', '__')}@{sha}.tar.gz")
    if not os.path.exists(tgz):
        subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", f"{tgz}.part", f"https://codeload.github.com/{repo}/tar.gz/{sha}"], check=True)
        os.replace(f"{tgz}.part", tgz)
    return tgz


def unpack(tgz, dest):
    with tarfile.open(tgz) as t:
        top = t.getmembers()[0].name.split("/")[0]
        t.extractall(dest, filter="data")
    return os.path.join(dest, top)


def norm(p):
    return p.strip().lstrip("./")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slice", default="holdout", choices=["holdout", "dev", "both"])
    ap.add_argument("--out")
    a = ap.parse_args()
    suite = json.load(open(os.path.join(HERE, "suite.json")))["harnesses"]["triage"]
    ids = []
    slice_of = {}
    if a.slice in ("holdout", "both"):
        ids += suite["holdout"]
        slice_of.update({t: "holdout" for t in suite["holdout"]})
    if a.slice in ("dev", "both"):
        dev = suite["dev"]["discriminative"] + suite["dev"]["regression"]
        ids += dev
        slice_of.update({t: "dev" for t in dev})
    rows = {r["instance_id"]: r for r in map(json.loads, open(os.path.join(KIT, "evals", "external", "data", "swe-bench-lite-loc", "tasks.jsonl")))}
    out = []
    for i, tid in enumerate(ids):
        r = rows[tid]
        gold = set(r["gold_files"])
        tmp = tempfile.mkdtemp(prefix="hk-eloc-")
        try:
            root = unpack(tarball(r["repo"], r["base_commit"]), tmp)
            t0 = time.time()
            with open_workspace(root, persist=False) as ws:
                hits = ws.code.locate(r["problem_statement"], max_files=10, max_units=0)
            ms = round((time.time() - t0) * 1000)
            files = [norm(f["path"]) for f in hits["files"] if not f.get("is_test")]
            rank = next((k + 1 for k, f in enumerate(files) if f in gold), None)
            out.append({"task": tid, "slice": slice_of[tid], "repo": r["repo"], "rank": rank, "top": files[:5], "gold": sorted(gold), "ms": ms})
            print(f"[{i + 1}/{len(ids)}] {tid:40s} rank {rank if rank else '-':>2}  {ms} ms", file=sys.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    def summarize(rows):
        n = len(rows)
        acc = lambda k: round(sum(1 for o in rows if o["rank"] and o["rank"] <= k) / n, 3) if n else None
        return {"tasks": n, "acc_at_1": acc(1), "acc_at_3": acc(3), "acc_at_5": acc(5), "acc_at_10": acc(10), "median_ms": sorted(o["ms"] for o in rows)[n // 2] if n else None}

    summary = {s: summarize([o for o in out if o["slice"] == s]) for s in sorted(set(slice_of.values()))}
    result = {"slice": a.slice, "summary": summary, "tasks": out}
    if a.out:
        json.dump(result, open(a.out, "w"), indent=1)
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
