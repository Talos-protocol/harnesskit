#!/usr/bin/env python3
"""Pluck the release eval suite from the vendored public benchmarks (design doc 23 §2).

  python3 -I evals/release/pluck.py            # write evals/release/suite.json
  python3 -I evals/release/pluck.py --check    # exit 1 if suite.json differs from a fresh selection

No model, no network. Deterministic: every choice is a salted sha256 order within a stratum.

Two slices per benchmark:

  holdout   tasks HarnessKit has never been run on (no trial in any recorded round, valid or not),
            stratified by what predicts difficulty, chosen by salted hash. Only the holdout decides a
            release, and it is used once: after a release run, re-select with a new salt.
  dev       tasks with recorded outcomes, for iterating on the harness: the discriminative ones
            (some runs solved them, some did not) and a small regression slice (solved by every run).

Why not the whole benchmark: release runs are paid GPU time, and most of a benchmark's tasks tell
two harness versions apart about as well as a coin. Stratifying keeps the subset's mix of
difficulty, and the dev slice's past outcomes say where the signal is (tinyBenchmarks, Polo et al.
2024; Anthropic, "Demystifying evals for AI agents", 2026).
"""

import argparse
import hashlib
import json
import os
import re
import sys
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(os.path.dirname(HERE))
DATA = os.path.join(KIT, "evals", "external", "data")
RESULTS = os.path.join(KIT, "evals", "experiments", "results")
OUT = os.path.join(HERE, "suite.json")

SALT = "hk-release-1"
# release-1 was plucked before suites recorded their rounds: these are the rounds it saw.
PRE_ROUNDS_FIELD = [
    "invalid-lift-aider-polyglot-python-kaggle-run1", "invalid-lift-coding-tasks-claude-code-run1", "invalid-lift-musique-ans-kaggle-run1",
    "lab-loop-v2-research-modal", "lab-loop-v2-triage-modal", "lab-loop-v2b-research-modal", "lab-loop-v2b-triage-modal",
    "lift-aider-polyglot-python-adaptive-modal", "lift-aider-polyglot-python-candidates-modal", "lift-aider-polyglot-python-kaggle",
    "lift-coding-tasks-claude-code", "lift-musique-ans-adaptive-modal", "lift-musique-ans-kaggle", "lift-swe-bench-lite-loc-adaptive-modal",
]
# Holdout sizes per harness, sized to one release run on one GPU (doc 23 §4).
SIZES = {"research": 40, "triage": 30, "coding": 20, "multi": 15}
DEV_DISCRIMINATIVE = 20
DEV_REGRESSION = 8


def order(ids, salt):
    return sorted(ids, key=lambda i: hashlib.sha256(f"{salt}|{i}".encode()).hexdigest())


def allocate(strata, n):
    """Proportional allocation with at least one per stratum (largest remainders), capped by stratum size."""
    total = sum(len(v) for v in strata.values())
    keys = sorted(strata, key=lambda k: (-len(strata[k]), k))
    if n >= total:
        return {k: len(strata[k]) for k in keys}
    base = {k: min(len(strata[k]), max(1, int(n * len(strata[k]) / total))) for k in keys}
    while sum(base.values()) > n:
        k = max((k for k in keys if base[k] > 1), key=lambda k: base[k])
        base[k] -= 1
    rema = sorted(keys, key=lambda k: -(n * len(strata[k]) / total - int(n * len(strata[k]) / total)))
    i = 0
    while sum(base.values()) < n:
        k = rema[i % len(rema)]
        if base[k] < len(strata[k]):
            base[k] += 1
        i += 1
    return base


def stratified(strata, n, salt):
    alloc = allocate(strata, n)
    picked = []
    for k in sorted(alloc):
        picked += order(strata[k], f"{salt}|{k}")[: alloc[k]]
    return order(picked, salt), alloc


def rounds():
    """Every recorded round (a results directory with grades)."""
    return [e for e in sorted(os.listdir(RESULTS)) if os.path.exists(os.path.join(RESULTS, e, "grades.jsonl"))] if os.path.isdir(RESULTS) else []


def history(only=None):
    """Per task: every recorded outcome (any round, arm, model), and the set of tasks ever run.
    `only` limits it to the rounds a suite was plucked from, so a suite reproduces after later runs."""
    seen, outcomes = set(), defaultdict(list)
    for exp in rounds():
        if only is not None and exp not in only:
            continue
        g = os.path.join(RESULTS, exp, "grades.jsonl")
        if not os.path.exists(g):
            continue
        for line in open(g):
            r = json.loads(line)
            task = r["key"].split("|")[0]
            seen.add(task)
            if not exp.startswith("invalid-"):
                outcomes[task].append(bool(r["grade"]["pass"]))
    return seen, outcomes


def dev_slice(ids, outcomes, salt):
    rated = [(t, outcomes[t]) for t in ids if len(outcomes.get(t, [])) >= 2]
    disc = [t for t, o in rated if 0 < sum(o) < len(o)]
    # Most discriminative first: solve rate closest to one half, then the salted order.
    disc = sorted(order(disc, salt), key=lambda t: abs(sum(outcomes[t]) / len(outcomes[t]) - 0.5))[:DEV_DISCRIMINATIVE]
    reg = order([t for t, o in rated if all(o)], salt)[:DEV_REGRESSION]
    return {"discriminative": disc, "regression": reg, "rates": {t: round(sum(outcomes[t]) / len(outcomes[t]), 3) for t in disc + reg}}


def jsonl(path):
    return [json.loads(line) for line in open(path)]


def build(only=None):
    seen, outcomes = history(only)
    benches = {}

    # Research: MuSiQue-Ans, stratified by hop count (2, 3, 4 hops: harder with more hops).
    # musique-ans-200: the first 200 of the vendored sample (the file grows; its prefixes never change).
    mq = jsonl(os.path.join(DATA, "musique-ans", "tasks.jsonl"))[:200]
    hops = lambda i: i.split("hop")[0]
    strata = defaultdict(list)
    for r in mq:
        if r["id"] not in seen:
            strata[f"{hops(r['id'])}hop"].append(r["id"])
    hold, alloc = stratified(strata, SIZES["research"], f"{SALT}|research")
    benches["research"] = {
        "benchmark": "musique-ans-200",
        "grader": "MuSiQue exact match against the answer and its aliases (official metric)",
        "stratified_by": "hop count",
        "pool": {k: len(v) for k, v in sorted(strata.items())},
        "allocation": alloc,
        "holdout": hold,
        "dev": dev_slice([r["id"] for r in mq], outcomes, f"{SALT}|research|dev"),
    }

    # Triage: SWE-bench Lite file localization, stratified by repository (repositories differ in size and style).
    sw = jsonl(os.path.join(DATA, "swe-bench-lite-loc", "tasks.jsonl"))
    strata = defaultdict(list)
    for r in sw:
        if r["instance_id"] not in seen:
            strata[r["repo"]].append(r["instance_id"])
    hold, alloc = stratified(strata, SIZES["triage"], f"{SALT}|triage")
    benches["triage"] = {
        "benchmark": "swe-bench-lite-loc",
        "grader": "Acc@1: the top-ranked file is one the gold patch changes (LocAgent/Agentless file-level setting)",
        "stratified_by": "repository",
        "pool": {k: len(v) for k, v in sorted(strata.items())},
        "allocation": alloc,
        "holdout": hold,
        "dev": dev_slice([r["instance_id"] for r in sw], outcomes, f"{SALT}|triage|dev"),
    }

    # Coding and multi: ClassEval (stdlib-only classes, as the benchmark adapter serves them), stratified by
    # class size; the two harnesses get disjoint tasks. Polyglot is dev only: every exercise has been run and
    # the adaptive design was shaped by its failures (doc 18 §4.3), so it cannot hold out anything.
    ce = [r for r in jsonl(os.path.join(DATA, "classeval", "tasks.jsonl")) if str(r.get("stdlib_only")) == "True"]
    # The adapter's own exclusions (environment-dependent tests), read from it so the two cannot drift.
    src = open(os.path.join(KIT, "ts", "src", "evals", "external", "public-bench.ts")).read()
    excluded = set(re.findall(r'"(ClassEval_\d+)"', re.search(r"CLASSEVAL_EXCLUDED = \[([^\]]*)\]", src).group(1)))
    defs = lambda r: len(re.findall(r"^    def (?!__init__)", r["skeleton"], re.M))
    median = sorted(defs(r) for r in ce)[len(ce) // 2]
    size = lambda r: "small" if defs(r) <= median else "large"
    strata = defaultdict(list)
    for r in ce:
        if r["task_id"] not in seen and r["task_id"] not in excluded:
            strata[size(r)].append(r["task_id"])
    coding, alloc_c = stratified(strata, SIZES["coding"], f"{SALT}|coding")
    rest = {k: [t for t in v if t not in coding] for k, v in strata.items()}
    multi, alloc_m = stratified(rest, SIZES["multi"], f"{SALT}|multi")
    for harness, hold, alloc in (("coding", coding, alloc_c), ("multi", multi, alloc_m)):
        benches[harness] = {
            "benchmark": "classeval",
            "grader": "the class's hidden unittest suite (ClassEval's own tests)",
            "stratified_by": f"class size (methods besides __init__: up to {median}, more)",
            "pool": {k: len(v) for k, v in sorted(strata.items())},
            "allocation": alloc,
            "holdout": hold,
            "dev": {"discriminative": [], "regression": [], "rates": {}},
        }
    pg = sorted(d for d in os.listdir(os.path.join(DATA, "aider-polyglot-python")) if not d.startswith("."))
    benches["coding"]["dev_benchmark"] = "aider-polyglot-python"
    benches["coding"]["dev"] = dev_slice(pg, outcomes, f"{SALT}|coding|dev")

    overlap = set(benches["coding"]["holdout"]) & set(benches["multi"]["holdout"])
    assert not overlap, overlap
    for b in benches.values():
        assert not set(b["holdout"]) & seen, "a holdout task has been run before"
    return {
        "schema": "harnesskit-evals/release-suite/0.1",
        "salt": SALT,
        "method": "holdout: never-run tasks, stratified, salted sha256 order; dev: recorded tasks by solve rate (doc 23 §2)",
        "seen_tasks": len(seen),
        "rounds": sorted(only) if only is not None else rounds(),
        "harnesses": benches,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="replay the selection against the rounds the suite was plucked from")
    ap.add_argument("--force", action="store_true", help="overwrite a suite with the same salt (never for a suite a release has used)")
    a = ap.parse_args()
    old = open(OUT).read() if os.path.exists(OUT) else ""
    if a.check:
        if not old:
            sys.exit("no evals/release/suite.json to check")
        only = json.loads(old).get("rounds") or PRE_ROUNDS_FIELD
        if (json.dumps(build(only), indent=1) + "\n") != old:
            sys.exit("evals/release/suite.json does not reproduce: the data or pluck.py changed")
        print("suite.json is current")
        return
    if old and json.loads(old).get("salt") == SALT and not a.force:
        sys.exit(f"suite.json for salt {SALT} exists (its holdout may be spent); set a new SALT for the next release")
    suite = build()
    open(OUT, "w").write(json.dumps(suite, indent=1) + "\n")
    for h, b in suite["harnesses"].items():
        print(f"{h:9s} {b['benchmark']:20s} holdout {len(b['holdout']):3d} {b['allocation']}  dev {len(b['dev']['discriminative'])}+{len(b['dev']['regression'])}")


if __name__ == "__main__":
    main()
