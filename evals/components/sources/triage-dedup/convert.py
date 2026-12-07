"""Build the FROZEN test split for triage.dedup_fingerprint from GitBugs
(Patil & Jadon 2025, arXiv:2504.09651; https://github.com/av9ash/gitbugs, CC BY 4.0):
real Apache Jira bug reports (HBase, Hadoop, Cassandra, Spark) with
maintainer-marked duplicate pairs and GitBugs' own train/test pair split.

    python3 -I evals/components/sources/triage-dedup/fetch.py     # into the gitignored cache
    python3 -I evals/components/sources/triage-dedup/convert.py

Positives: pairs from GitBugs' TEST pair files (`<project>_bugs-test.csv`), sorted
by sha256(SALT + ids), N_POS of them, spread over projects in proportion.
Negatives: pairs of reports from the same project, neither of which appears in
any GitBugs duplicate pair (train, test or combined) nor has Resolution
"Duplicate". Half are RANDOM pairs; half are HARD pairs that share the project's
"Affects Version/s" and were created within 30 days of each other (chosen by
metadata only, never by the scorer under test). Selection is deterministic.

Label noise, stated up front: a negative is "not marked duplicate", which is not
proof of a distinct root cause; a positive is a maintainer's duplicate closure,
which the dev label policy treats as the definition. Text is `Summary\n\nDescription`
(the harness's `title\n\nbody`), with the description truncated to MAX_DESC chars.
"""
import csv
import hashlib
import json
import os
import random
import sys
from datetime import datetime

COMMIT = "eadf2d6794990a1aaa26d0ae15391f29f8969301"
PROJECTS = ["hbase", "hadoop", "cassandra", "spark"]
SALT = "hk-dedup-test-v1:"
N_POS = 75
N_NEG = 75
MAX_DESC = 4000

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
CACHE = os.path.join(HERE, "..", ".cache", "dedup")
OUT = os.path.join(ROOT, "evals", "components", "test", "triage-dedup.json")
DEV = os.path.join(ROOT, "evals", "components", "dev", "triage-dedup.json")
csv.field_size_limit(10**9)


def h(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def read_pairs(path: str) -> list:
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8", errors="replace") as f:
        return [(r["Issue id"].strip(), r["Duplicate id"].strip()) for r in csv.DictReader(f) if r.get("Issue id") and r.get("Duplicate id")]


def created(s: str):
    try:
        return datetime.strptime(s.strip(), "%d/%b/%y %H:%M")
    except Exception:
        return None


def main() -> None:
    files = {}
    for p in PROJECTS:
        for k in ("bugs", "bugs-test", "bugs-train"):
            path = os.path.join(CACHE, f"{p}_{k}.csv")
            if not os.path.exists(path):
                sys.exit(f"missing {path}; run fetch.py first")
            files[f"{p}_{k}.csv"] = hashlib.sha256(open(path, "rb").read()).hexdigest()

    reports = {}
    test_pairs = []
    in_any_pair = set()
    for p in PROJECTS:
        with open(os.path.join(CACHE, f"{p}_bugs.csv"), encoding="utf-8", errors="replace") as f:
            for r in csv.DictReader(f):
                iid = (r.get("Issue id") or "").strip()
                if iid:
                    reports[(p, iid)] = r
        for kind in ("bugs-test", "bugs-train", "bugs-combined"):
            for a, b in read_pairs(os.path.join(CACHE, f"{p}_{kind}.csv")):
                in_any_pair.update({(p, a), (p, b)})
                if kind == "bugs-test":
                    test_pairs.append((p, a, b))

    def text(key) -> str:
        r = reports[key]
        desc = (r.get("Description") or "").replace("\r\n", "\n")
        if len(desc) > MAX_DESC:
            desc = desc[:MAX_DESC] + "\n[truncated]"
        return f"{(r.get('Summary') or '').strip()}\n\n{desc}".strip()

    # positives
    usable, seen_pos = [], set()
    for (p, a, b) in test_pairs:
        k = (p,) + tuple(sorted([a, b]))
        if (p, a) in reports and (p, b) in reports and a != b and k not in seen_pos:
            seen_pos.add(k)
            usable.append((p, a, b))
    usable.sort(key=lambda t: h(SALT + "|".join(t)))
    pos = usable[:N_POS]

    # negatives
    rng = random.Random(int(h(SALT + "neg")[:8], 16))
    per_project = {p: sorted(k for k in reports if k[0] == p and k not in in_any_pair and (reports[k].get("Resolution") or "").strip().lower() != "duplicate") for p in PROJECTS}
    # hard candidates: same project and Affects Version/s, created within 30 days (metadata only)
    hard_pool = {}
    for p, pool in per_project.items():
        groups = {}
        for k in pool:
            ver = (reports[k].get("Affects Version/s") or "").strip()
            c = created(reports[k].get("Created") or "")
            if ver and c:
                groups.setdefault(ver, []).append((c, k))
        cands = []
        for items in groups.values():
            items.sort()
            for i in range(len(items)):
                for j in range(i + 1, len(items)):
                    if (items[j][0] - items[i][0]).days > 30:
                        break
                    cands.append((items[i][1], items[j][1]))
        cands.sort(key=lambda ab: h(SALT + ab[0][1] + "|" + ab[1][1]))
        hard_pool[p] = cands
    # same project mix as the positives
    quota = {p: 0 for p in PROJECTS}
    for p, _a, _b in pos:
        quota[p] += 1
    neg, seen = [], set()
    for p in PROJECTS:
        want = quota[p]
        n_hard = want // 2
        hard = [ab for ab in hard_pool[p] if (ab[0][1], ab[1][1]) not in seen][:n_hard]
        for a, b in hard:
            seen.add((a[1], b[1]))
            neg.append((p, a[1], b[1], "hard"))
        pool = per_project[p]
        tries = 0
        while sum(1 for x in neg if x[0] == p) < want and tries < 100000:
            tries += 1
            a, b = rng.choice(pool), rng.choice(pool)
            key = tuple(sorted([a[1], b[1]]))
            if a == b or key in seen:
                continue
            seen.add(key)
            neg.append((p, a[1], b[1], "random"))

    cases = []
    for p, a, b in pos:
        cases.append({"id": f"gb-{p}-{a}-{b}", "category": f"jira-duplicate/{p}", "duplicate": True, "a": text((p, a)), "b": text((p, b)), "source": {"dataset": "gitbugs", "project": p, "issue_ids": [a, b], "pair_split": "test"}})
    for p, a, b, kind in neg:
        cases.append({"id": f"gb-{p}-{a}-{b}-neg", "category": f"jira-not-duplicate-{kind}/{p}", "duplicate": False, "a": text((p, a)), "b": text((p, b)), "source": {"dataset": "gitbugs", "project": p, "issue_ids": [a, b], "negative": kind}})
    cases.sort(key=lambda c: h(SALT + c["id"]))

    dev = json.load(open(DEV, encoding="utf-8"))
    out = {
        "split": "test",
        "version": "1",
        "description": "FROZEN test split for the duplicate scorer: real Apache Jira bug-report pairs from GitBugs (maintainer-marked duplicates from GitBugs' test pair split, plus random and metadata-hard non-duplicate pairs). Generated by evals/components/sources/triage-dedup/convert.py; do not edit by hand.",
        "label_policy": dev["label_policy"] + " Test-split labels: duplicate = the tracker marks the pair as duplicates (GitBugs pair files); not duplicate = neither report is in any GitBugs duplicate pair or resolved as Duplicate (noisy: an unmarked duplicate is possible).",
        "licence": "CC BY 4.0. Derived from GitBugs (Patil & Jadon 2025, https://github.com/av9ash/gitbugs, commit " + COMMIT + "), which collects public Apache Jira issues. Attribution required: https://creativecommons.org/licenses/by/4.0/",
        "source": {"dataset": "av9ash/gitbugs", "commit": COMMIT, "files_sha256": files, "salt": SALT},
        "operating_points": dev["operating_points"],
        "cases": cases,
    }
    text_out = json.dumps(out, indent=2, ensure_ascii=False) + "\n"
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text_out)
    print(f"test/triage-dedup.json: {len(cases)} pairs ({len(pos)} duplicate, {len(neg)} not; hard negatives {sum(1 for n in neg if n[3] == 'hard')}) sha256 {h(text_out)}")


if __name__ == "__main__":
    main()
